/**
 * Pure ServiceArea.ProgressReporting and multi-room area advancement helpers
 * extracted from RoombaDevice.
 */

import { ServiceArea } from 'matterbridge/matter/clusters';
import type { RoombaStatus } from './roombaConnection.js';

export interface MissionProgressEntry {
  areaId: number;
  status: ServiceArea.OperationalStatus;
}

/**
 * Compute which area the robot is likely cleaning during a multi-room mission.
 * Prefers `sqft` progress over wall-clock elapsed time and applies the
 * monotonic `missionMaxIndex` ratchet.
 */
export function computeCurrentAreaProgress(
  status: Pick<RoombaStatus, 'missionSqft'>,
  selectedAreas: readonly number[],
  missionStartSqft: number | undefined,
  missionStartMs: number | undefined,
  roomCleanSqft: number,
  roomCleanDurationMs: number,
  missionMaxIndex: number,
  now = Date.now(),
): { index: number; targetArea: number; signal: string } | null {
  if (selectedAreas.length <= 1) return null;

  const totalRooms = selectedAreas.length;
  let indexRaw: number;
  let signal: string;

  const sqftDelta = Math.max(0, status.missionSqft - (missionStartSqft ?? 0));
  if (sqftDelta > 0) {
    // sqft-driven: advance every `roomCleanSqft` of cleaned area.
    indexRaw = Math.floor(sqftDelta / roomCleanSqft);
    signal = `sqft=${sqftDelta.toFixed(0)} (threshold ${roomCleanSqft}/room)`;
  } else if (missionStartMs !== undefined) {
    // Time-driven fallback.
    const elapsedMs = now - missionStartMs;
    indexRaw = Math.floor(elapsedMs / roomCleanDurationMs);
    signal = `elapsed=${Math.round(elapsedMs / 60000)}min`;
  } else {
    return null;
  }

  // Ratchet: never regress past the highest index we've reached this mission.
  const index = Math.min(Math.max(indexRaw, missionMaxIndex), totalRooms - 1);
  return { index, targetArea: selectedAreas[index], signal };
}

/**
 * Initialize the progress array when a mission starts. Every selected area
 * gets `Pending` except the first, which is marked `Operating`.
 */
export function createMissionProgress(areaIds: readonly number[]): MissionProgressEntry[] {
  return areaIds.map((areaId, i) => ({
    areaId,
    status: i === 0 ? ServiceArea.OperationalStatus.Operating : ServiceArea.OperationalStatus.Pending,
  }));
}

/**
 * Mark a specific area's progress state. Returns `changed: false` when absent
 * or already at the requested status.
 */
export function updateAreaProgress(
  entries: readonly MissionProgressEntry[],
  areaId: number,
  status: ServiceArea.OperationalStatus,
): { entries: MissionProgressEntry[]; changed: boolean } {
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.areaId === areaId && entry.status !== status) {
      changed = true;
      return { ...entry, status };
    }
    return entry;
  });
  return { entries: next, changed };
}

/**
 * Advance progress markers to reflect a `currentArea` transition:
 *   - everything earlier in the selectedAreas list gets `Completed`
 *     (preserving already-Skipped markers)
 *   - the new current area gets `Operating`
 *   - anything after stays whatever it already was (usually Pending)
 */
export function advanceProgressEntries(
  entries: readonly MissionProgressEntry[],
  selectedAreas: readonly number[],
  areaId: number,
): { entries: MissionProgressEntry[]; changed: boolean } {
  const targetIdx = selectedAreas.indexOf(areaId);
  if (targetIdx === -1) {
    return { entries: [...entries], changed: false };
  }
  let changed = false;
  const next = entries.map((entry) => {
    const entryIdx = selectedAreas.indexOf(entry.areaId);
    if (entryIdx === -1) return entry;
    let desired = entry.status;
    if (entryIdx < targetIdx) {
      // Only mark Completed if not already terminal — preserves Skipped
      // states that the iRobot-app-skip handler may have set.
      if (
        entry.status === ServiceArea.OperationalStatus.Pending ||
        entry.status === ServiceArea.OperationalStatus.Operating
      ) {
        desired = ServiceArea.OperationalStatus.Completed;
      }
    } else if (entryIdx === targetIdx) {
      desired = ServiceArea.OperationalStatus.Operating;
    }
    if (desired !== entry.status) {
      changed = true;
      return { ...entry, status: desired };
    }
    return entry;
  });
  return { entries: next, changed };
}

/**
 * Terminate the progress array at mission end. On a clean finish everything
 * that isn't already Skipped becomes Completed. On error, whatever was
 * Operating becomes Skipped (the mission ended before that area was done)
 * and any Pending entries stay Pending (per spec — "not yet started").
 */
export function finalizeProgressEntries(
  entries: readonly MissionProgressEntry[],
  errored: boolean,
): { entries: MissionProgressEntry[]; changed: boolean } {
  if (entries.length === 0) {
    return { entries: [], changed: false };
  }
  let changed = false;
  const next = entries.map((entry) => {
    if (errored) {
      if (entry.status === ServiceArea.OperationalStatus.Operating) {
        changed = true;
        return { ...entry, status: ServiceArea.OperationalStatus.Skipped };
      }
    } else if (
      entry.status === ServiceArea.OperationalStatus.Operating ||
      entry.status === ServiceArea.OperationalStatus.Pending
    ) {
      changed = true;
      return { ...entry, status: ServiceArea.OperationalStatus.Completed };
    }
    return entry;
  });
  return { entries: next, changed };
}

export function formatProgressLog(entries: readonly MissionProgressEntry[]): string {
  const statusName = (s: ServiceArea.OperationalStatus): string =>
    s === ServiceArea.OperationalStatus.Pending
      ? 'Pending'
      : s === ServiceArea.OperationalStatus.Operating
        ? 'Operating'
        : s === ServiceArea.OperationalStatus.Skipped
          ? 'Skipped'
          : 'Completed';
  return `PROG: ${entries.map((p) => `area ${p.areaId}=${statusName(p.status)}`).join(', ')}`;
}
