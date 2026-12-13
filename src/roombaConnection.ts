/**
 * Roomba connection manager using dorita980 for local MQTT communication.
 */

import { Local, type RobotState } from 'dorita980';
import { EventEmitter } from 'events';
import type { AnsiLogger } from 'matterbridge/logger';
import {
  buildRoombaInfo,
  buildRoombaStatus,
  classifyRoombaFamily,
  detectInstalledTool,
  extractSkippedRegions,
  formatStateDeltas,
  mergeDiscoveredRegions,
  type VerboseStateSignatures,
} from './roombaState.js';

const ROBOT_CIPHERS = ['AES128-SHA256', 'TLS_AES_256_GCM_SHA384'];
const CONNECT_TIMEOUT_MS = 30_000;

export interface RoombaRoomConfig {
  /** Matter area ID (uint32). Must be unique per device. Presented to controllers. */
  areaId: number;
  /**
   * Roomba's internal region identifier, as reported by the robot in
   * `lastCommand.regions[*].region_id`. Required for room-targeted cleans to work —
   * the plugin translates the Matter areaId back to this string before sending the
   * `cleanRoom` command. If omitted, room-targeted cleans for this area fall back
   * to a whole-home clean.
   */
  regionId?: string;
  /**
   * Region type for the robot: `"rid"` for rooms (default), `"zid"` for zones.
   * Pulled from `lastCommand.regions[*].type` during discovery.
   */
  regionType?: string;
  /** User-facing room name shown in the Matter controller. */
  name: string;
  /**
   * Optional Matter AreaNamespace tag (from matterbridge/matter/tags),
   * e.g. "LivingRoom", "Kitchen", "Bedroom".
   */
  type?: string;
  /** Optional floor number (defaults to 0). */
  floor?: number;
  /**
   * Matter map id this room belongs to — must match a `mapId` in the device's
   * `maps` array. If omitted and `maps` is configured, falls back to the first
   * map. If `maps` is empty/unset, ignored.
   */
  mapId?: number;
}

/**
 * A Roomba persistent map. Multi-map / multi-floor homes (j7+, j9+, s9+) have
 * distinct pmaps per floor; configure one entry per floor and each room points
 * at its owning map by `mapId`.
 */
export interface RoombaMapConfig {
  /** Matter map identifier (uint32). Must be unique within this device. */
  mapId: number;
  /** Human-readable label the Matter controller displays (e.g. "Main Floor"). */
  name: string;
  /**
   * Persistent map id this Matter map represents. Used when dispatching room
   * cleans — overrides the device-level `pmapId` for rooms on this map.
   */
  pmapId: string;
  /** User map version id that pairs with this `pmapId`. */
  userPmapvId?: string;
}

export interface RoombaDeviceConfig {
  name?: string;
  blid: string;
  password: string;
  ipAddress: string;
  refreshInterval?: number;
  idleRefreshInterval?: number;
  /** Marker set during platform startup when this device's creds came from cloud lookup. */
  _resolvedFromCloud?: boolean;
  /** Model name override for the Matter BasicInformation cluster (e.g. "Roomba j5+"). */
  model?: string;
  /** Vendor name override (default "iRobot"). */
  vendor?: string;
  /**
   * Expose the robot as its OWN independent Matter server node (own QR code, own pairing)
   * instead of a bridged endpoint under the Matterbridge aggregator.
   *
   * Default: `true`. Recommended for Apple Home and Google Home — both controllers
   * handle standalone RVC devices better than bridged ones (bridged mode causes metadata
   * to appear as "Matterbridge/Aggregator" and creates a ghost "unsupported device" in
   * single-device bridges).
   *
   * Set to `false` if you prefer a single pairing code for all Matterbridge plugins;
   * be aware that Apple Home may display the vacuum metadata incorrectly in that mode.
   */
  serverMode?: boolean;
  /** Optional list of rooms to expose as Matter service areas. */
  rooms?: RoombaRoomConfig[];
  /**
   * Optional list of maps. Provide one entry per pmap when a j-series or
   * s-series Roomba has Imprint Smart Maps for multiple floors. Each room's
   * `mapId` picks which map it lives on. If unset, the device is treated as
   * single-map and the top-level `pmapId` / `userPmapvId` apply to every room.
   */
  maps?: RoombaMapConfig[];
  /**
   * Persistent map identifier for this robot's active map (`pmap_id` from the
   * robot's `lastCommand`). Required for room-targeted cleans. Auto-captured in
   * discovery mode; user pastes into config alongside `rooms`.
   */
  pmapId?: string;
  /**
   * User's version identifier for the active map (`user_pmapv_id`). Required by
   * the `cleanRoom` command alongside `pmapId`. Auto-captured in discovery mode.
   */
  userPmapvId?: string;
  /**
   * When true, every time the robot reports a room-based clean command, the plugin
   * logs a copy-paste-ready JSON snippet with the captured region IDs. Turn on,
   * clean each room once from the iRobot app, copy the snippet into `rooms`,
   * turn this off.
   */
  discoverRooms?: boolean;
  /**
   * Estimated minutes per room. Fallback signal for advancing
   * `ServiceArea.currentArea` during a multi-room clean, used when the robot
   * isn't reporting `cleanMissionStatus.sqft` (rare on j5+/j7/j9/i/s models).
   * Default 10.
   */
  roomCleanDurationMinutes?: number;
  /**
   * Estimated square feet the robot cleans per room before the controller UI
   * advances to the next selected room. This is the PRIMARY signal (pauses
   * during recharge/stuck events, unlike wall-clock time). Default 75 sqft
   * (about 7 m²). Tune down for studio-sized rooms, up for open-plan spaces.
   */
  roomCleanSqft?: number;
  /**
   * Dev-only: dump every raw MQTT state delta to the log. Use to discover robot
   * state fields the plugin doesn't yet parse.
   */
  verboseState?: boolean;
  /**
   * Populate `NetworkCommissioning` cluster + `GeneralDiagnostics.NetworkInterfaces`
   * on the Matter root node with the VACUUM'S own Wi-Fi info (SSID, MAC, Type=WiFi)
   * instead of leaving matter.js's auto-populated host-NIC defaults in place.
   *
   * Default: `true`. Set to `false` if your Matter controller (notably
   * Apple Home on some iOS versions) gets stuck in "Updating…" after the
   * plugin is updated — Apple's Home hub is spec-strict and may not tolerate
   * the NetworkCommissioning cluster being added post-commissioning without
   * re-pairing. Turning this off reverts to the pre-v1.7 display (Network
   * type: Ethernet, MAC: bridge host's, SSID: blank) but keeps the rest of
   * the plugin working.
   *
   * After flipping this, remove + re-pair the accessory from the affected
   * controller for the change to take effect cleanly.
   */
  exposeRobotNetworkInfo?: boolean;

  /**
   * Override `GeneralDiagnostics.NetworkInterfaces` on the root endpoint
   * with a synthetic entry carrying the Roomba's own MAC + type=WiFi
   * (instead of the Matterbridge host's real NIC info that matter.js
   * auto-populates). Default: **false**.
   *
   * The Matter spec (§11.11.6.7) defines `NetworkInterfaces` as
   * diagnostic-only — it's supposed to reflect the adapters the device
   * itself actually sees — and faking it with another device's MAC has
   * caused Apple Home (iOS) to enter a "Updating…" loop after network
   * transitions (WiFi off/on, leaving home and returning). The theory
   * is that iOS Home uses the MAC + empty-IP-lists combination as a
   * reachability-integrity check and gets confused when the MAC doesn't
   * match anything routable from its local subnet.
   *
   * With this set to `false` (default) HA's "Matter Info" shows the
   * Matterbridge host's MAC instead of the Roomba's — which is less
   * intuitive but spec-compliant and doesn't upset iOS Home. The SSID
   * still displays correctly (that's via the separate
   * `NetworkCommissioning` cluster, which is read-only and safe).
   *
   * Turn this on only to experiment with showing the Roomba's MAC. You'll
   * need to re-pair the accessory from any Apple devices after toggling,
   * and watch for regression across network transitions.
   */
  overrideRobotNetworkInterfaces?: boolean;

  /**
   * Master kill-switch: when true, the plugin skips ALL v1.7.0+ root-node
   * customizations — no `BasicInformation` overrides (vendor/product/
   * version/partNumber/productLabel/serialNumber stay at matterbridge's
   * defaults), no `NetworkCommissioning` attach (no SSID display), no
   * `GeneralDiagnostics` override. Endpoint-level features (RVC clusters,
   * ServiceArea PROG, etc.) are unaffected.
   *
   * Use this to bisect Apple Home connectivity issues: if iOS Home is
   * stable with this true and broken with this false, the regression is
   * caused by one of the root-level schema enhancements. Re-enable
   * components one at a time (clear this flag, then toggle
   * `exposeRobotNetworkInfo`/`overrideRobotNetworkInterfaces`) to find
   * the exact culprit.
   *
   * Default: false. This is a debug aid — leave it off in normal use.
   */
  disableRootCustomizations?: boolean;

  /**
   * Include the extended BasicInformation fields added in v1.7.0
   * (`partNumber`, `productLabel`, `serialNumber`) when overriding the
   * root node identity. The v1.6.0 baseline (`vendorName`, `productName`,
   * `softwareVersion*`, `hardwareVersion*`) is always set when the master
   * `disableRootCustomizations` is off.
   *
   * Default: false. Useful for bisecting iOS Home connectivity regressions
   * — Apple may be sensitive to writing fields that the spec marks as
   * Fixed (set-once) on an already-commissioned device.
   */
  useExtendedBasicInformation?: boolean;

  /**
   * When a `selectAreas` command lands during an active mission, stop the
   * current mission and immediately re-issue a `cleanRoom` with the new area
   * list. Default: true (Option A semantics — matches iOS/macOS Home's
   * expectation that the selection change takes effect immediately).
   *
   * Set to false to reject mid-mission changes with `InvalidInMode` instead —
   * the user must pause/stop the current clean and re-select. Honest and
   * spec-compliant (see Matter 1.4 §1.17.7.1 status codes), but requires a
   * manual extra step from the user.
   *
   * Reserved for v1.7.1 — config surface lands in 1.7.0 so upgraders don't
   * have to re-edit when the behavior ships.
   */
  interruptOnMidMissionSelectAreas?: boolean;

  /**
   * Work around iOS Home's room-picker UI regression where picking "All Rooms"
   * (which Matter represents as `selectAreas([])`, an unconstrained mission)
   * leaves the picker checkboxes displaying only the first configured room.
   *
   * When enabled (default), the plugin echoes the FULL list of configured
   * areaIds back to the `SelectedAreas` attribute whenever the controller
   * sends an empty `selectAreas` command — so iOS Home's summary flip to
   * "All Rooms" after a few seconds. macOS Home handles the empty-list
   * semantic correctly and doesn't need this.
   *
   * This mildly violates Matter spec §1.17.6.4 ("SelectedAreas shall NOT be
   * updated outside of processing a SelectAreas command") — the two
   * representations are functionally identical for a Roomba, but a strict
   * controller could theoretically differentiate them. Disable this once
   * Apple ships a fix in iOS Home.
   */
  iosAllRoomsWorkaround?: boolean;
}

export interface DiscoveredRegion {
  regionId: string;
  type: string;
  /** First time we saw this region (ms since epoch). */
  firstSeen: number;
}

export interface DiscoveredMap {
  pmapId: string;
  userPmapvId?: string;
  regions: DiscoveredRegion[];
}

export interface RoombaInfo {
  name: string;
  sku: string;
  softwareVer: string;
  hardwareVer: string;
  /**
   * Network identity reported by the ROBOT ITSELF over MQTT. Lets the plugin
   * populate Matter's `NetworkCommissioning.Networks[]` with the vacuum's
   * actual Wi-Fi — which is what HA / Google Home display under "Matter Info"
   * — instead of the Matterbridge host's network (the default matter.js
   * picks when no NetworkCommissioning cluster is present).
   *
   * All fields are optional: older firmware occasionally omits `wlcfg`
   * / `netinfo` blocks entirely, and the type shim falls through to undefined
   * rather than erroring.
   */
  network: {
    /** Vacuum's MAC (colon-separated hex). Falls back to undefined if absent. */
    mac?: string;
    /** Wi-Fi SSID the vacuum is associated with. */
    ssid?: string;
    /** AP BSSID the vacuum is connected to. */
    bssid?: string;
  };
  /**
   * Capability flags the robot broadcasts over MQTT. We read a handful of fields
   * to decide which Matter clean modes to advertise — older models (i3+/i4+,
   * 600/700 series) don't support multi-pass or carpet boost, so offering
   * Quick/DeepClean on those is just lying to the controller.
   *
   * Field semantics, reverse-engineered across dorita980 / NickWaterton /
   * iRobot community threads:
   *   - multiPass: 0 = unsupported, >=1 = supports single/two-pass selection
   *   - carpetBoost: 0 = unsupported, >=1 = supports Eco/Auto/Performance
   *   - pp (power pass): Roomba's internal boost-on-carpet-auto toggle
   *   - eco: supports eco cleaning profile
   *   - edge: supports edge-clean toggle
   */
  capabilities: {
    multiPass: boolean;
    carpetBoost: boolean;
  };
}

/**
 * Robot hardware family classification, derived at startup from `sku`.
 * Drives which Matter `RvcCleanMode` options the plugin advertises.
 */
export type RoombaFamily =
  /** Vacuum-only (900, i1-i4, older). */
  | 'vacuum'
  /** Swappable: ships with a bin; owner can physically swap in a mop reservoir
   *  (j5, j6, some i7s). Mop and Vacuum modes are mutually exclusive at any moment. */
  | 'swappable'
  /** Combo: integrated bin+tank, auto-switches per surface (j7 Combo, j9 Combo). */
  | 'combo'
  /** Mop-only (Braava m6, m8). */
  | 'mop'
  /** Unknown SKU — default to vacuum-only to avoid surfacing a mop option that doesn't work. */
  | 'unknown';

/**
 * Snapshot of the currently-installed cleaning tool, derived from MQTT state.
 * Used alongside `RoombaFamily` to decide which modes are currently *available*
 * (vs. theoretically supported) on swappable models.
 */
export interface RoombaInstalledTool {
  /** Dust bin is physically installed and ready to collect debris. */
  binInstalled: boolean;
  /** Water tank / mop reservoir is installed. */
  mopInstalled: boolean;
  /**
   * Combo-only: `detectedPad === "invalid"` or any pad error state.
   * Controllers should treat mop modes as blocked when this is true.
   */
  padFaulted: boolean;
}

export interface RoombaStatus {
  running: boolean;
  charging: boolean;
  docking: boolean;
  paused: boolean;
  stuck: boolean;
  batteryLevel: number;
  binFull: boolean;
  tankLevel: number;
  phase: string;
  errorCode: number;
  cycle: string;
  name: string;
  /** Cumulative square feet cleaned this mission (from cleanMissionStatus.sqft). */
  missionSqft: number;
  /** Mission elapsed minutes (from cleanMissionStatus.mssnM). */
  missionElapsedMin: number;
  /** Historical average mission length in minutes (from bbmssn.aMssnM). 0 if unknown. */
  avgMissionMin: number;
  /** Live-state tool detection used to gate Vacuum vs Mop clean modes. */
  installedTool: RoombaInstalledTool;
}

export class RoombaConnection extends EventEmitter {
  private robot: Local | null = null;
  private cipherIndex = 0;
  private connected = false;
  private connecting = false;
  private disconnectEmitted = false;
  private latestState: RobotState = {};
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeRefreshMs: number;
  private readonly idleRefreshMs: number;
  /** Accumulated map of pmap_id -> discovered rooms, populated while `discoverRooms` is on. */
  private readonly discoveredMaps = new Map<string, DiscoveredMap>();

  constructor(
    private readonly config: RoombaDeviceConfig,
    private readonly log: AnsiLogger,
  ) {
    super();
    this.activeRefreshMs = (config.refreshInterval ?? 10) * 1000;
    this.idleRefreshMs = (config.idleRefreshInterval ?? 120) * 1000;
  }

  async connect(): Promise<void> {
    if (this.connected || this.connecting) return;
    this.connecting = true;

    try {
      for (let attempt = 0; attempt < ROBOT_CIPHERS.length; attempt++) {
        const cipher = ROBOT_CIPHERS[this.cipherIndex];
        this.log.debug(`Connecting to Roomba ${this.config.blid} at ${this.config.ipAddress} (cipher: ${cipher})`);

        try {
          await this.attemptConnect(cipher);
          this.log.info(`Connected to Roomba ${this.config.blid}`);
          this.disconnectEmitted = false;
          return;
        } catch (err) {
          this.log.warn(`Connection failed with cipher ${cipher}: ${err}`);
          this.teardownRobot();
          this.cipherIndex = (this.cipherIndex + 1) % ROBOT_CIPHERS.length;
        }
      }

      throw new Error(`Failed to connect to Roomba ${this.config.blid} after trying all ciphers`);
    } finally {
      this.connecting = false;
    }
  }

  private attemptConnect(cipher: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Connection timed out'));
      }, CONNECT_TIMEOUT_MS);

      try {
        this.robot = new Local(this.config.blid, this.config.password, this.config.ipAddress, 2, {
          ciphers: cipher,
        });

        this.robot.on('connect', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          this.connected = true;
          this.startPolling();
          resolve();
        });

        this.robot.on('state', (state: RobotState) => {
          this.mergeState(state);
          if (this.config.verboseState) this.logStateDelta(state);
          this.emit('stateUpdate', this.getStatus());
        });

        this.robot.on('close', () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(new Error('Connection closed before established'));
            return;
          }
          this.handleDisconnect('close');
        });

        this.robot.on('offline', () => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(new Error('Robot offline during connect'));
            return;
          }
          this.log.warn(`Roomba ${this.config.blid} went offline`);
          this.handleDisconnect('offline');
        });

        this.robot.on('error', (...args: unknown[]) => {
          const err = args[0] instanceof Error ? args[0] : new Error(String(args[0]));
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            reject(err);
          }
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  private handleDisconnect(reason: string): void {
    this.connected = false;
    this.stopPolling();
    this.teardownRobot();
    if (!this.disconnectEmitted) {
      this.disconnectEmitted = true;
      this.log.debug(`Roomba ${this.config.blid} disconnect emitted (reason: ${reason})`);
      this.emit('disconnected');
    }
  }

  private teardownRobot(): void {
    if (!this.robot) return;
    try {
      this.robot.removeAllListeners();
    } catch {
      // ignore
    }
    try {
      this.robot.end();
    } catch {
      // ignore
    }
    this.robot = null;
  }

  private mergeState(state: RobotState): void {
    Object.assign(this.latestState, state);
    this.captureDiscovery(state);
    this.captureSkipCommand(state);
  }

  private lastSeenCommandTime: number | undefined;
  /** Tracks the most recent skip command we emitted, so we don't re-emit on state heartbeats. */
  private lastSkipCommandTime: number | undefined;

  private captureSkipCommand(state: RobotState): void {
    const skipped = extractSkippedRegions(state, this.lastSkipCommandTime);
    if (!skipped) return;
    this.lastSkipCommandTime = skipped.nextLastSkipCommandTime;
    this.emit('regionsSkipped', skipped.skippedRegionIds);
  }

  private captureDiscovery(state: RobotState): void {
    const discovery = mergeDiscoveredRegions(this.discoveredMaps, state, this.lastSeenCommandTime);
    if (!discovery) return;
    this.lastSeenCommandTime = discovery.nextLastSeenCommandTime;
    this.emit('roomsInMission', discovery.roomsInMission);
    if (discovery.roomsDiscovered) {
      this.emit('roomsDiscovered', discovery.roomsDiscovered);
    }
  }

  /** Returns the current discovery catalog (may be empty). */
  getDiscoveredMaps(): DiscoveredMap[] {
    return Array.from(this.discoveredMaps.values());
  }

  /** Signature of the last mission/command/pose/bbmssn slice we logged, for dedup. */
  private lastVerboseSignatures: VerboseStateSignatures = {};

  private logStateDelta(state: RobotState): void {
    for (const line of formatStateDeltas(state, this.lastVerboseSignatures)) {
      this.log.info(line);
    }
  }

  getInfo(): RoombaInfo {
    return buildRoombaInfo(this.latestState, this.config);
  }

  classifyFamily(): RoombaFamily {
    return classifyRoombaFamily(this.latestState, this.config.model);
  }

  getInstalledTool(): RoombaInstalledTool {
    return detectInstalledTool(this.latestState);
  }

  getStatus(): RoombaStatus {
    return buildRoombaStatus(this.latestState, this.config);
  }

  private startPolling(): void {
    this.stopPolling();
    const status = this.getStatus();
    const interval = status.running || status.docking ? this.activeRefreshMs : this.idleRefreshMs;
    this.refreshTimer = setInterval(() => {
      this.refreshState();
    }, interval);
  }

  private stopPolling(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private async refreshState(): Promise<void> {
    if (!this.robot || !this.connected) return;
    try {
      const state = await this.robot.getRobotState(['batPct', 'bin', 'cleanMissionStatus', 'tankLvl']);
      this.mergeState(state);
      this.emit('stateUpdate', this.getStatus());

      // Adjust polling rate based on activity
      const status = this.getStatus();
      const desiredInterval = status.running || status.docking ? this.activeRefreshMs : this.idleRefreshMs;
      if (this.refreshTimer) {
        this.stopPolling();
        this.refreshTimer = setInterval(() => this.refreshState(), desiredInterval);
      }
    } catch (err) {
      this.log.debug(`Failed to refresh state for ${this.config.blid}: ${err}`);
    }
  }

  /**
   * Wait briefly for at least one MQTT state message from the robot, then return whatever
   * identifying fields we've accumulated. Unlike `getRobotState`, this does NOT block until
   * every requested field has been seen — some fields (e.g. `hardwareVer`) may never arrive
   * from newer models, so we take a best-effort snapshot instead.
   *
   * Also proactively requests `wlcfg` + `netinfo` (the vacuum's own Wi-Fi
   * config) via dorita980's `getWirelessConfig()` — these are NOT in the
   * default state stream, so without an explicit fetch `info.network.ssid`
   * stays undefined and the Matter `NetworkCommissioning` wiring falls back
   * to the host's network.
   */
  async fetchIdentity(timeoutMs = 5_000): Promise<RoombaInfo> {
    if (!this.connected) {
      throw new Error('Not connected');
    }
    if (!this.latestState.sku && !this.latestState.softwareVer) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        const once = () => {
          clearTimeout(timer);
          resolve();
        };
        this.once('stateUpdate', once);
      });
    }

    // Explicitly request the wireless config block. This is a separate MQTT
    // preferences request and may take a second or two — time-box so we don't
    // hold up startup if the robot is slow to respond, and swallow errors
    // (older Roombas without the API just fall back to undefined SSID).
    if (!this.latestState.wlcfg && this.robot) {
      try {
        const wireless = await Promise.race([
          this.robot.getWirelessConfig(),
          new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('wireless-config timeout')), 4_000)),
        ]);
        this.mergeState(wireless);
      } catch (err) {
        this.log.debug(`getWirelessConfig failed: ${err}`);
      }
    }

    return this.getInfo();
  }

  async clean(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.clean();
  }

  /** Start a mapping / training run (Roomba explores and refines its pmap). */
  async train(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.train();
  }

  /**
   * Apply a pair of cleaning-power preferences (carpet boost + passes). Used
   * when the controller picks a `RvcCleanMode` like Auto / Quick / Max /
   * DeepClean — each of these presets corresponds to a specific combination.
   * The robot stores these persistently; subsequent `clean()`/`cleanRoom()`
   * commands use whatever preset was last applied.
   */
  async applyCleaningPreset(
    preset: 'auto' | 'quick' | 'max' | 'deep',
  ): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    switch (preset) {
      case 'auto':
        await this.robot.setCarpetBoostAuto();
        await this.robot.setCleaningPassesAuto();
        return;
      case 'quick':
        // Eco carpet boost + single pass = fast, quiet, light clean.
        await this.robot.setCarpetBoostEco();
        await this.robot.setCleaningPassesOne();
        return;
      case 'max':
        // Performance boost + auto passes = high suction, smart pass count.
        await this.robot.setCarpetBoostPerformance();
        await this.robot.setCleaningPassesAuto();
        return;
      case 'deep':
        // Performance boost + two passes = thorough double-cover.
        await this.robot.setCarpetBoostPerformance();
        await this.robot.setCleaningPassesTwo();
        return;
    }
  }

  /**
   * Start a room-targeted clean. `regions` must contain one or more
   * `{ region_id, type }` pairs — the robot rejects the command if any region is
   * not present in its active pmap. `pmapId` + `userPmapvId` identify which map
   * version those regions belong to.
   */
  async cleanRoom(
    pmapId: string,
    userPmapvId: string | undefined,
    regions: Array<{ region_id: string; type: string }>,
  ): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    if (regions.length === 0) {
      throw new Error('cleanRoom called with no regions; falling back to full clean is the caller\u2019s responsibility');
    }
    await this.robot.cleanRoom({
      ordered: 1,
      pmap_id: pmapId,
      user_pmapv_id: userPmapvId,
      regions,
    });
  }

  async pause(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.pause();
  }

  async resume(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.resume();
  }

  async stop(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.stop();
  }

  async dock(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.dock();
  }

  async find(): Promise<void> {
    if (!this.robot) throw new Error('Not connected');
    await this.robot.find();
  }

  disconnect(): void {
    this.stopPolling();
    this.teardownRobot();
    this.connected = false;
    // Intentionally do not emit 'disconnected' on explicit disconnect.
    this.disconnectEmitted = true;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getBlid(): string {
    return this.config.blid;
  }

  getDeviceName(): string {
    return this.config.name ?? `Roomba ${this.config.blid}`;
  }
}
