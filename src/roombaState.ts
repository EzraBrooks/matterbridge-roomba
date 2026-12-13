/**
 * Pure state-parsing, discovery, and diagnostic formatting functions extracted
 * from RoombaConnection.
 */

import type { RobotState } from 'dorita980';
import type {
  DiscoveredMap,
  RoombaDeviceConfig,
  RoombaFamily,
  RoombaInfo,
  RoombaInstalledTool,
  RoombaStatus,
} from './roombaConnection.js';

export interface RoomsInMissionEvent {
  pmapId: string;
  userPmapvId: string | undefined;
  command: string;
  selectAll: boolean;
  regions: Array<{
    regionId: string;
    type: string;
    params: unknown;
  }>;
  newRegionIds: string[];
  time: number | undefined;
}

export interface VerboseStateSignatures {
  mission?: string;
  lastCommand?: string;
  pose?: string;
  bbmssn?: string;
  [capKey: string]: string | undefined;
}

/**
 * Decode the Roomba's hex-encoded SSID (firmware reports UTF-8 bytes as a
 * hex string, no length prefix). Returns the decoded text, or the original
 * input when it doesn't look like a valid hex pair-string.
 */
export function decodeRoombaSsid(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (!/^[0-9a-fA-F]+$/.test(raw) || raw.length % 2 !== 0) return raw;
  try {
    const decoded = Buffer.from(raw, 'hex').toString('utf8');
    // Guard against all-zero / non-printable payloads. Keep the raw string
    // if the decoded value contains control characters — Matter would
    // reject those anyway.
    if (!/^[\x20-\x7E\u00A0-\uFFFF]+$/.test(decoded)) return raw;
    return decoded;
  } catch {
    return raw;
  }
}

/**
 * Detect when the user (or anyone) pressed the "skip room" button on the iRobot
 * app. This is the ONE real-time per-region signal Roomba firmware exposes —
 * `sqft`/`mssnM` stay at 0 on j5+/j7+ so time-based cycling is the only
 * automatic fallback, but skips let us advance currentArea precisely when a
 * human actually moves the robot past a room.
 */
export function extractSkippedRegions(
  state: RobotState,
  lastSkipCommandTime: number | undefined,
): { skippedRegionIds: string[]; nextLastSkipCommandTime: number | undefined } | null {
  const lc = state.lastCommand;
  if (!lc || lc.command !== 'skip') return null;
  if (!Array.isArray(lc.regions) || lc.regions.length === 0) return null;
  // lastCommand.time is a seconds-since-epoch timestamp of when the command ran.
  // Use it to dedup across repeated state heartbeats that echo the same command.
  if (lc.time === lastSkipCommandTime) return null;
  return {
    skippedRegionIds: lc.regions.map((r) => r.region_id),
    nextLastSkipCommandTime: lc.time,
  };
}

/**
 * If a `lastCommand` with regions has just arrived, merge its regions into the discovered
 * map set and return payloads for `roomsInMission` and `roomsDiscovered`.
 */
export function mergeDiscoveredRegions(
  discoveredMaps: Map<string, DiscoveredMap>,
  state: RobotState,
  lastSeenCommandTime: number | undefined,
  now = Date.now(),
): {
  nextLastSeenCommandTime: number | undefined;
  roomsInMission: RoomsInMissionEvent;
  roomsDiscovered?: DiscoveredMap[];
} | null {
  const lc = state.lastCommand;
  if (!lc || !lc.pmap_id || !Array.isArray(lc.regions) || lc.regions.length === 0) return null;

  // Only fire once per distinct mission (lastCommand.time is the mission timestamp).
  if (lc.time && lc.time === lastSeenCommandTime) return null;

  const existing = discoveredMaps.get(lc.pmap_id) ?? {
    pmapId: lc.pmap_id,
    userPmapvId: lc.user_pmapv_id,
    regions: [],
  };
  if (lc.user_pmapv_id) existing.userPmapvId = lc.user_pmapv_id;

  const newRegionIds: string[] = [];
  for (const region of lc.regions) {
    if (!region || !region.region_id) continue;
    if (existing.regions.some((r) => r.regionId === region.region_id)) continue;
    existing.regions.push({
      regionId: region.region_id,
      type: region.type ?? 'rid',
      firstSeen: now,
    });
    newRegionIds.push(region.region_id);
  }
  discoveredMaps.set(lc.pmap_id, existing);

  // Per-mission event: tell listeners what was in THIS command (regardless of
  // whether it's new or a repeat). This is what makes "clean one room, see its id"
  // work as an identification strategy.
  const roomsInMission: RoomsInMissionEvent = {
    pmapId: lc.pmap_id,
    userPmapvId: lc.user_pmapv_id,
    command: lc.command,
    selectAll: lc.select_all ?? false,
    regions: lc.regions.map((r) => ({
      regionId: r.region_id,
      type: r.type ?? 'rid',
      params: r.params,
    })),
    newRegionIds,
    time: lc.time,
  };

  return {
    nextLastSeenCommandTime: lc.time,
    roomsInMission,
    roomsDiscovered: newRegionIds.length > 0 ? Array.from(discoveredMaps.values()) : undefined,
  };
}

/**
 * Emit compact one-line log entries for the bits of robot state we care about,
 * but ONLY when they've changed since the last log. Robot sends heartbeat state
 * messages every ~2s; without this dedup the log gets spammed with identical lines.
 */
export function formatStateDeltas(state: RobotState, lastSignatures: VerboseStateSignatures): string[] {
  const lines: string[] = [];

  if (state.cleanMissionStatus) {
    const cms = state.cleanMissionStatus as typeof state.cleanMissionStatus & { sqft?: number };
    const sig = `${cms.cycle}|${cms.phase}|${cms.mssnM}|${cms.sqft ?? ''}|${cms.error}|${cms.nMssn}|${cms.notReady}`;
    if (sig !== lastSignatures.mission) {
      lastSignatures.mission = sig;
      lines.push(
        `[mission] cycle=${cms.cycle} phase=${cms.phase} mssnM=${cms.mssnM} ` +
          `sqft=${cms.sqft ?? '-'} err=${cms.error} nMssn=${cms.nMssn} notReady=${cms.notReady}`,
      );
    }
  }
  const lc = state.lastCommand;
  if (lc) {
    const regionList = lc.regions?.map((r) => r.region_id).join(',') ?? '-';
    const sig = `${lc.command}|${lc.initiator}|${lc.time}|${lc.pmap_id ?? ''}|${regionList}|${lc.ordered}`;
    if (sig !== lastSignatures.lastCommand) {
      lastSignatures.lastCommand = sig;
      lines.push(
        `[lastCommand] command=${lc.command} initiator=${lc.initiator} time=${lc.time} ` +
          `pmap_id=${lc.pmap_id ?? '-'} regions=[${regionList}] ordered=${lc.ordered}`,
      );
    }
  }
  const pose = (state as { pose?: { point?: { x: number; y: number }; theta?: number } }).pose;
  if (pose?.point) {
    // Round pose to integer so every millimetre of robot movement doesn't spam the log.
    const sig = `${Math.round(pose.point.x)}|${Math.round(pose.point.y)}|${Math.round(pose.theta ?? 0)}`;
    if (sig !== lastSignatures.pose) {
      lastSignatures.pose = sig;
      lines.push(`[pose] x=${pose.point.x} y=${pose.point.y} theta=${pose.theta}`);
    }
  }
  const bb = (state as { bbmssn?: { aMssnM?: number; nMssnC?: number } }).bbmssn;
  if (bb?.aMssnM !== undefined) {
    const sig = `${bb.aMssnM}|${bb.nMssnC}`;
    if (sig !== lastSignatures.bbmssn) {
      lastSignatures.bbmssn = sig;
      lines.push(`[bbmssn] aMssnM=${bb.aMssnM} nMssnC=${bb.nMssnC}`);
    }
  }
  // Capabilities + installed-tool fields. Only log once per connection when
  // they appear; they're static per robot/tool-swap and noisy otherwise.
  const capFields: Array<[string, unknown]> = [
    ['sku', (state as { sku?: string }).sku],
    ['cap', (state as { cap?: unknown }).cap],
    ['tankLvl', (state as { tankLvl?: number }).tankLvl],
    ['bin', (state as { bin?: unknown }).bin],
    ['mopReady', (state as { mopReady?: unknown }).mopReady],
    ['detectedPad', (state as { detectedPad?: unknown }).detectedPad],
    ['padWetness', (state as { padWetness?: unknown }).padWetness],
    ['subModSwVer', (state as { subModSwVer?: unknown }).subModSwVer],
    ['mac', (state as { mac?: unknown }).mac],
    ['wlcfg', (state as { wlcfg?: unknown }).wlcfg],
    ['netinfo', (state as { netinfo?: unknown }).netinfo],
    ['wifistat', (state as { wifistat?: unknown }).wifistat],
  ];
  for (const [name, val] of capFields) {
    if (val === undefined) continue;
    const sigKey = `cap:${name}`;
    const sig = JSON.stringify(val);
    if (sig !== lastSignatures[sigKey]) {
      lastSignatures[sigKey] = sig;
      lines.push(`[${name}] ${sig}`);
    }
  }

  return lines;
}

export function buildRoombaInfo(
  s: RobotState,
  config: Pick<RoombaDeviceConfig, 'blid' | 'name' | 'model'>,
): RoombaInfo {
  const cap = (s as { cap?: Record<string, unknown> }).cap ?? {};
  const asNum = (v: unknown): number => (typeof v === 'number' ? v : 0);
  const sku = (s.sku as string | undefined) ?? config.model ?? 'Roomba';
  // j-series firmware doesn't populate `hardwareVer` in the MQTT state
  // stream. Rather than show "unknown" in HA's Matter Info pane, derive a
  // meaningful value from the SKU + bootloader rev (subModSwVer.mobBtl).
  // Falls back to the SKU alone when bootloader info is missing.
  const bootloader = (s.subModSwVer as { mobBtl?: string } | undefined)?.mobBtl;
  const rawHwVer = s.hardwareVer as string | undefined;
  const hardwareVer =
    rawHwVer && rawHwVer !== 'unknown'
      ? rawHwVer
      : bootloader
        ? `${sku} (bootloader ${bootloader})`
        : sku;
  return {
    name: s.name ?? config.name ?? `Roomba ${config.blid}`,
    sku,
    softwareVer: (s.softwareVer as string | undefined) ?? 'unknown',
    hardwareVer,
    network: {
      mac: s.mac,
      // Roomba firmware reports SSID as a hex-encoded string (e.g.
      // `426C756520526162626974` for "Blue Rabbit") — straight ASCII bytes,
      // no length prefix, no UTF-8 surprises we've ever seen. Decode here
      // so Matter sees the human-readable name. Fall back to the raw value
      // if decoding fails (non-hex, odd length, etc.).
      ssid: decodeRoombaSsid(s.wlcfg?.ssid),
      bssid: s.netinfo?.bssid,
    },
    capabilities: {
      multiPass: asNum(cap.multiPass) >= 1,
      // Carpet-boost / power-pass indicator varies across firmware generations:
      //   - 980 / i7 era exposed `cap.carpetBoost` explicitly.
      //   - 980 also uses `cap.pp` (power-pass) for the same thing.
      //   - j-series drops the explicit flag but publishes
      //     `cap.floorTypeDetect` (the sensor that drives auto-boost), which
      //     any robot with carpet-boost support also has.
      // Accept any of the three so we don't under-report Max/DeepClean on
      // newer models that implicitly support them.
      carpetBoost:
        asNum(cap.carpetBoost) >= 1 ||
        asNum(cap.pp) >= 1 ||
        asNum(cap.floorTypeDetect) >= 1,
    },
  };
}

/**
 * Classify the robot into a cleaning-mode family based on its SKU. This drives
 * which Matter `RvcCleanMode` options the plugin advertises at startup.
 *
 * Roomba SKUs follow the pattern `<letter><digits><modifiers>`:
 *   - j5*, j6*, i7+ (pre-Combo): bin standard, mop reservoir is a sold-separately swap.
 *   - j7/j9 with "Combo" marker: integrated bin+tank, auto-switches per surface.
 *   - m6, m8 (Braava): mop-only.
 *   - i1-i4, 600/700/800/900 series, s9: vacuum-only.
 *
 * The Combo identifier isn't in SKU — iRobot uses model suffixes like "J7 Combo".
 * The cloud API returns distinct SKUs for Combo units (e.g. `j755040`) but the
 * difference from a non-Combo `j755020` isn't published. Fall back to checking
 * whether live state ever reports `tankLvl` or `mopReady` — if yes, treat as combo.
 */
export function classifyRoombaFamily(state: RobotState, configModel?: string): RoombaFamily {
  const sku = (state.sku ?? configModel ?? '').toString();
  const head = sku.slice(0, 1).toLowerCase();

  if (head === 'm') return 'mop';

  // Combo detection: live state has revealed tank/mop fields → treat as combo.
  // This covers j7/j9 Combo, s9+ Combo, and future combo units regardless of SKU.
  if (state.tankLvl !== undefined || state.mopReady !== undefined) {
    return 'combo';
  }

  // j/i series: swappable models ship with a swappable bin + optional mop cartridge.
  // j1-j6 pre-Combo are classic swappable; j7/j9 non-Combo are rare but possible.
  if ((head === 'j' || head === 'i') && /^[ji][1-6]/.test(sku)) {
    return 'swappable';
  }

  // Older vacuum-only models (600-900) and s-series, plus i1-i4.
  if (head === 's' || /^\d{3}/.test(sku) || (head === 'i' && /^i[1-4]/.test(sku))) {
    return 'vacuum';
  }

  // Newer j7/j9 default to combo-ish to surface options; runtime gating still
  // applies. Unknown SKUs fall back to vacuum-only to avoid false mop promises.
  if (head === 'j') return 'combo';
  return 'unknown';
}

/**
 * Read current tool installation from MQTT state. Used to gate which modes
 * are *currently* available on swappable models (owner physically swapped to
 * the mop reservoir) and to detect pad faults on combo units.
 */
export function detectInstalledTool(s: RobotState): RoombaInstalledTool {
  const binInstalled = s.bin?.present !== false; // missing field defaults to "present"
  const mopInstalled =
    (typeof s.tankLvl === 'number' && s.tankLvl >= 0 && s.bin?.present === false) ||
    s.mopReady?.tankPresent === true ||
    (s.detectedPad !== undefined && s.detectedPad !== 'invalid');
  const padFaulted = s.detectedPad === 'invalid';
  return { binInstalled, mopInstalled, padFaulted };
}

export function buildRoombaStatus(
  s: RobotState,
  config: Pick<RoombaDeviceConfig, 'blid' | 'name'>,
): RoombaStatus {
  const phase = s.cleanMissionStatus?.phase ?? 'charge';
  const cycle = s.cleanMissionStatus?.cycle ?? 'none';
  const errorCode = s.cleanMissionStatus?.error ?? 0;

  const running = phase === 'run';
  const charging = phase === 'charge' || phase === 'recharge';
  const docking = phase === 'hmUsrDock' || phase === 'hmMidMsn' || phase === 'hmPostMsn';
  const paused = !running && cycle === 'clean' && phase === 'stop';
  const stuck = phase === 'stuck';

  return {
    running,
    charging,
    docking,
    paused,
    stuck,
    batteryLevel: s.batPct ?? 0,
    binFull: s.bin?.full ?? false,
    tankLevel: s.tankLvl ?? 0,
    phase,
    errorCode,
    cycle,
    name: s.name ?? config.name ?? `Roomba ${config.blid}`,
    missionSqft: s.cleanMissionStatus?.sqft ?? 0,
    missionElapsedMin: s.cleanMissionStatus?.mssnM ?? 0,
    avgMissionMin: s.bbmssn?.aMssnM ?? 0,
    installedTool: detectInstalledTool(s),
  };
}
