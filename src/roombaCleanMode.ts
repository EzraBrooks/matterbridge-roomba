/**
 * Pure RvcCleanMode capability, validation, preset, and room-planning helpers
 * extracted from RoombaDevice.
 */

import { RvcCleanMode, RvcOperationalState } from 'matterbridge/matter/clusters';
import type {
  RoombaFamily,
  RoombaInstalledTool,
  RoombaMapConfig,
  RoombaRoomConfig,
  RoombaStatus,
} from './roombaConnection.js';
import {
  CLEAN_MODE_VACUUM,
  CLEAN_MODE_MOP,
  CLEAN_MODE_VACUUM_THEN_MOP,
  CLEAN_MODE_DEEP_CLEAN,
  CLEAN_MODE_MAX,
  CLEAN_MODE_QUICK,
} from './stateMapping.js';

export interface CleanModeCapabilities {
  multiPass: boolean;
  carpetBoost: boolean;
}

export type RoomCleanPlan =
  | { kind: 'wholeHome'; warning: string }
  | {
      kind: 'roomClean';
      pmapId: string;
      userPmapvId: string | undefined;
      regions: Array<{ region_id: string; type: string }>;
      warning?: string;
    };

/**
 * Build the `SupportedModes` list for RvcCleanMode based on the robot's family
 * classification. A Matter-spec-compliant implementation:
 *   - vacuum-only robots: [Vacuum]
 *   - mop-only robots (Braava m-series): [Mop]
 *   - swappable (j5/j6 with sold-separately mop reservoir): [Vacuum, Mop]
 *     Runtime gating rejects the mode that doesn't match the installed tool.
 *   - combo (j7/j9 Combo, auto-switching): [Vacuum, Mop, VacuumThenMop]
 *     Also expose DeepClean which maps to Roomba's two-pass carpet mode.
 *
 * We always include at least one entry (Matter conformance requires a non-empty
 * SupportedModes list). DeepClean is added across all vacuum-capable families
 * because `carpetBoost` is available on any Roomba with floor-type detection.
 */
export function buildSupportedCleanModes(
  family: RoombaFamily,
  caps: CleanModeCapabilities,
): RvcCleanMode.ModeOption[] {
  const modes: RvcCleanMode.ModeOption[] = [];
  const addVacuum = family !== 'mop';
  const addMop = family === 'mop' || family === 'swappable' || family === 'combo';
  const addCombo = family === 'combo';

  if (addVacuum) {
    modes.push({
      label: 'Vacuum',
      mode: CLEAN_MODE_VACUUM,
      modeTags: [
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Auto },
      ],
    });
    // Quick (single pass) — gated on the robot supporting pass selection. A
    // 600-series without multi-pass would silently ignore the preference write,
    // so we just don't offer the mode.
    if (caps.multiPass) {
      modes.push({
        label: 'Quick',
        mode: CLEAN_MODE_QUICK,
        modeTags: [
          { value: RvcCleanMode.ModeTag.Vacuum },
          { value: RvcCleanMode.ModeTag.Quick },
          { value: RvcCleanMode.ModeTag.LowEnergy },
        ],
      });
    }
    // Max Power (performance boost) — gated on carpet boost support.
    if (caps.carpetBoost) {
      modes.push({
        label: 'Max Power',
        mode: CLEAN_MODE_MAX,
        modeTags: [
          { value: RvcCleanMode.ModeTag.Vacuum },
          { value: RvcCleanMode.ModeTag.Max },
        ],
      });
    }
    // Deep Clean (two-pass + carpet boost) — needs BOTH caps.
    if (caps.multiPass && caps.carpetBoost) {
      modes.push({
        label: 'Deep Clean',
        mode: CLEAN_MODE_DEEP_CLEAN,
        modeTags: [
          { value: RvcCleanMode.ModeTag.Vacuum },
          { value: RvcCleanMode.ModeTag.DeepClean },
        ],
      });
    }
  }
  if (addMop) {
    modes.push({
      label: 'Mop',
      mode: CLEAN_MODE_MOP,
      modeTags: [{ value: RvcCleanMode.ModeTag.Mop }],
    });
  }
  if (addCombo) {
    modes.push({
      label: 'Vacuum then Mop',
      mode: CLEAN_MODE_VACUUM_THEN_MOP,
      // Matter's VacuumThenMop tag is the semantic one; carry Vacuum+Mop too so
      // older controllers that only look at primary tags still understand it.
      modeTags: [
        { value: RvcCleanMode.ModeTag.VacuumThenMop },
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Mop },
      ],
    });
  }

  // Safety net — every family must contribute at least one mode for Matter
  // conformance. 'unknown' falls through to plain Vacuum.
  if (modes.length === 0) {
    modes.push({
      label: 'Vacuum',
      mode: CLEAN_MODE_VACUUM,
      modeTags: [{ value: RvcCleanMode.ModeTag.Vacuum }],
    });
  }
  return modes;
}

/**
 * Check whether the robot can currently perform the requested clean mode.
 * Returns an InvalidInMode response struct when it can't (with human-readable
 * `statusText` the controller surfaces to the user), or `null` when the mode
 * is fine to proceed.
 *
 * Matter spec: ModeBase.ChangeToModeResponse statuses —
 *   0 = Success, 1 = UnsupportedMode, 2 = GenericFailure, 3 = InvalidInMode.
 * We use InvalidInMode (3) for tool-mismatch cases; the controller interprets
 * that as "not possible right now" rather than "the device doesn't support it
 * at all", which matches the semantics on a swappable robot.
 */
export function validateCleanMode(
  newMode: number,
  family: RoombaFamily,
  tool: RoombaInstalledTool,
): { status: number; statusText: string } | null {
  // Every vacuum-power preset (Vacuum / DeepClean / Max / Quick) requires the
  // bin to be installed on a swappable robot.
  const isVacuumMode =
    newMode === CLEAN_MODE_VACUUM ||
    newMode === CLEAN_MODE_DEEP_CLEAN ||
    newMode === CLEAN_MODE_MAX ||
    newMode === CLEAN_MODE_QUICK;
  const isMopMode = newMode === CLEAN_MODE_MOP;
  const isComboMode = newMode === CLEAN_MODE_VACUUM_THEN_MOP;

  if (family === 'swappable') {
    if (isMopMode && !tool.mopInstalled) {
      return {
        status: 3,
        statusText: 'Swap in the mop reservoir first — the bin is currently installed.',
      };
    }
    if (isVacuumMode && !tool.binInstalled) {
      return {
        status: 3,
        statusText: 'Swap in the dust bin first — the mop reservoir is currently installed.',
      };
    }
  }
  if ((isMopMode || isComboMode) && family === 'combo' && tool.padFaulted) {
    return { status: 3, statusText: 'Mop pad is missing or not detected. Reseat the pad.' };
  }
  // Combo & mop-only families accept mop modes unconditionally; the robot's
  // own "pad missing" error will surface via OperationalError if the user
  // starts cleaning without one.
  return null;
}

/**
 * For mop-involving clean modes (Mop, VacuumThenMop), sanity-check the
 * robot's tank/pad state BEFORE we dispatch the command. Returns the Matter
 * errorStateId + human-readable statusText when the mission would fail, or
 * null when we're good to go. Vacuum-only modes always return null.
 */
export function preRunMopGuard(
  mode: number,
  family: RoombaFamily,
  status: Pick<RoombaStatus, 'installedTool' | 'tankLevel'>,
  robotHasSeenTank: boolean,
): { errorStateId: number; statusText: string } | null {
  const isMopMode = mode === CLEAN_MODE_MOP;
  const isComboMode = mode === CLEAN_MODE_VACUUM_THEN_MOP;
  if (!isMopMode && !isComboMode) return null;
  const tool = status.installedTool;

  // Swappable robots need the mop reservoir swapped in before a mop mission.
  // Already enforced by validateCleanMode; double-check for combo/mop
  // families below.
  if (tool.padFaulted) {
    return {
      errorStateId: RvcOperationalState.ErrorState.MopCleaningPadMissing,
      statusText: 'Mop cleaning pad is missing or unreadable. Reseat the pad before starting.',
    };
  }
  // Combo / mop-only robots: tank must be present on the robot.
  if ((family === 'combo' || family === 'mop') && tool.mopInstalled === false) {
    return {
      errorStateId: RvcOperationalState.ErrorState.WaterTankMissing,
      statusText: 'Water tank is not installed. Attach the tank and retry.',
    };
  }
  // Tank installed but empty. Only check when the robot has actually
  // reported a non-zero level at some point this session (robotHasSeenTank
  // gate) — without that, a vacuum-only robot would trip this every time.
  if (robotHasSeenTank && status.tankLevel === 0) {
    return {
      errorStateId: RvcOperationalState.ErrorState.WaterTankEmpty,
      statusText: 'Water tank is empty. Refill and retry.',
    };
  }
  return null;
}

/**
 * Resolve Matter `selectedAreas` to Roomba pmap + regions, degrading cleanly
 * to whole-home clean when areas lack regionIds or no pmapId is configured.
 */
export function planRoomClean(
  selectedAreas: readonly number[],
  rooms: readonly RoombaRoomConfig[],
  maps: readonly RoombaMapConfig[],
  defaultPmapId: string | undefined,
  defaultUserPmapvId: string | undefined,
  deviceName: string,
): RoomCleanPlan {
  // Resolve Matter areaIds back to Roomba region metadata, and group by map
  // so we can verify the mission doesn't cross maps (the robot can't physically
  // clean rooms on two different pmaps in one mission — they're typically
  // different floors).
  const regions: Array<{ region_id: string; type: string }> = [];
  const unmappedAreas: number[] = [];
  const selectedMapIds = new Set<number | undefined>();
  for (const areaId of selectedAreas) {
    const room = rooms.find((r) => r.areaId === areaId);
    if (!room || !room.regionId) {
      unmappedAreas.push(areaId);
      continue;
    }
    regions.push({ region_id: room.regionId, type: room.regionType ?? 'rid' });
    selectedMapIds.add(room.mapId);
  }

  if (unmappedAreas.length > 0) {
    return {
      kind: 'wholeHome',
      warning:
        `selectAreas referenced Matter areaId(s) [${unmappedAreas.join(', ')}] that have no regionId in config — ` +
        `falling back to whole-home clean. Run discovery mode to capture regionIds and add them to rooms[].`,
    };
  }

  let warning: string | undefined;
  // Cross-map check (multi-floor j9+/s9+): if the user picked rooms spanning
  // two maps we can't satisfy both in one mission. Clean only the map the
  // first selected room is on and log the skip.
  if (selectedMapIds.size > 1) {
    const firstMapId = rooms.find((r) => r.areaId === selectedAreas[0])?.mapId;
    warning =
      `selectAreas spans multiple maps ${Array.from(selectedMapIds).join(', ')}; ` +
      `only cleaning rooms on map ${firstMapId}. Move the robot to each map for the remaining rooms separately.`;
    // Filter regions down to the first map's rooms.
    const filteredRegions = selectedAreas
      .map((id) => rooms.find((r) => r.areaId === id))
      .filter((r): r is RoombaRoomConfig => !!r && r.mapId === firstMapId && !!r.regionId)
      .map((r) => ({ region_id: r.regionId!, type: r.regionType ?? 'rid' }));
    regions.length = 0;
    regions.push(...filteredRegions);
  }

  // Pick the pmapId/userPmapvId for this mission. Look up from the `maps`
  // array if configured; else fall back to the device-level defaults.
  const missionMapId = rooms.find((r) => r.areaId === selectedAreas[0])?.mapId;
  const activeMap = missionMapId !== undefined ? maps.find((m) => m.mapId === missionMapId) : undefined;
  const missionPmapId = activeMap?.pmapId ?? defaultPmapId;
  const missionUserPmapvId = activeMap?.userPmapvId ?? defaultUserPmapvId;

  if (!missionPmapId) {
    return {
      kind: 'wholeHome',
      warning:
        `selectAreas requested but no pmapId configured for ${deviceName} — falling back to whole-home clean. ` +
        `Add the discovered pmapId/userPmapvId to your device config (or to the \`maps\` entry for multi-floor setups).`,
    };
  }

  return {
    kind: 'roomClean',
    pmapId: missionPmapId,
    userPmapvId: missionUserPmapvId,
    regions,
    warning,
  };
}

/**
 * Translate a Matter `RvcCleanMode` id to a Roomba cleaning preset. Returns
 * `null` for modes that don't correspond to a vacuum-power preset (e.g. Mop
 * modes — the Roomba picks suction automatically based on the installed tool).
 */
export function matterModeToPreset(mode: number): 'auto' | 'quick' | 'max' | 'deep' | null {
  switch (mode) {
    case CLEAN_MODE_VACUUM:
      return 'auto';
    case CLEAN_MODE_QUICK:
      return 'quick';
    case CLEAN_MODE_MAX:
      return 'max';
    case CLEAN_MODE_DEEP_CLEAN:
      return 'deep';
    default:
      return null;
  }
}
