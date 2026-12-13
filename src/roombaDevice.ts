/**
 * Roomba vacuum cleaner device for Matterbridge.
 * Wraps the RoboticVacuumCleaner base class and handles command routing.
 */

import { RoboticVacuumCleaner, MatterbridgeRvcOperationalStateServer } from 'matterbridge/devices';
import { MatterbridgeServiceAreaServer } from 'matterbridge';
import { RvcRunMode, RvcCleanMode, RvcOperationalState, ServiceArea } from 'matterbridge/matter/clusters';
import type { AnsiLogger } from 'matterbridge/logger';
import type { RoombaConnection, RoombaInfo, RoombaStatus, RoombaRoomConfig, RoombaMapConfig } from './roombaConnection.js';
import { buildSupportedAreas, buildSupportedMaps } from './serviceAreaBuilder.js';
import type { RoombaFamily } from './roombaConnection.js';

/**
 * Subclass of matterbridge's RoboticVacuumCleaner that enables the
 * Matter 1.4 ServiceArea `ProgressReporting` feature on the cluster, which
 * matterbridge's default wiring doesn't turn on. PROG lets us emit a
 * per-area Pending/Operating/Skipped/Completed status — the primary signal
 * Apple Home / Google Home consume for the "currently cleaning: Living Room"
 * progress display during a multi-room mission.
 *
 * We override `createDefaultServiceAreaClusterServer` (the method the parent
 * constructor invokes at line 91 of `roboticVacuumCleaner.ts`) so the behavior
 * gets registered with both the `Maps` and `ProgressReporting` features
 * enabled from the start. Re-wiring the behavior AFTER construction doesn't
 * work — matter.js treats behaviors as unique-per-cluster and `require()` is
 * a no-op if the cluster is already installed.
 */
class RoombaVacuumCleaner extends RoboticVacuumCleaner {
  override createDefaultServiceAreaClusterServer(
    supportedAreas?: ServiceArea.Area[],
    selectedAreas?: number[],
    currentArea?: number | null,
    supportedMaps?: ServiceArea.Map[],
  ): this {
    this.behaviors.require(
      MatterbridgeServiceAreaServer.with(
        ServiceArea.Feature.Maps,
        ServiceArea.Feature.ProgressReporting,
      ),
      {
        supportedAreas: supportedAreas ?? [],
        selectedAreas: selectedAreas ?? [],
        currentArea: currentArea !== undefined ? currentArea : null,
        supportedMaps: supportedMaps ?? [],
        estimatedEndTime: null,
        // PROG initial state — empty until a mission starts. Matter spec
        // §1.17.6.5 requires this to be non-null when the feature is enabled.
        progress: [],
      },
    );
    return this;
  }

  /**
   * Override matterbridge's RvcOperationalState wiring to ENABLE the optional
   * `operationCompletion` event (Matter 1.4 §7.4.8.2). matter.js leaves
   * optional events disabled unless explicitly enabled, and matterbridge's
   * `createDefaultRvcOperationalStateClusterServer` doesn't enable it — so a
   * `triggerEvent('rvcOperationalState', 'operationCompletion', …)` call
   * fails at runtime with "cluster … not found on endpoint" (the event isn't
   * registered). We re-require the SAME `MatterbridgeRvcOperationalStateServer`
   * (preserving its pause/resume/goHome command handling) but with the event
   * enabled, so our "cleaning finished" notification actually fires.
   *
   * NOTE: we deliberately do NOT manually trigger the mandatory
   * `operationalError` event — matter.js's OperationalStateServer auto-emits
   * it (with the spec payload `{ errorState }`) whenever the
   * `operationalError` attribute changes via setAttribute.
   */
  override createDefaultRvcOperationalStateClusterServer(
    phaseList: (string[]) | null = null,
    currentPhase: number | null = null,
    operationalStateList?: RvcOperationalState.OperationalStateStruct[],
    operationalState?: RvcOperationalState.OperationalState,
    operationalError?: RvcOperationalState.ErrorStateStruct,
  ): this {
    this.behaviors.require(
      MatterbridgeRvcOperationalStateServer.enable({ events: { operationCompletion: true } }),
      {
        phaseList,
        currentPhase,
        operationalStateList: operationalStateList ?? [
          { operationalStateId: RvcOperationalState.OperationalState.Stopped },
          { operationalStateId: RvcOperationalState.OperationalState.Running },
          { operationalStateId: RvcOperationalState.OperationalState.Paused },
          { operationalStateId: RvcOperationalState.OperationalState.Error },
          { operationalStateId: RvcOperationalState.OperationalState.SeekingCharger },
          { operationalStateId: RvcOperationalState.OperationalState.Charging },
          { operationalStateId: RvcOperationalState.OperationalState.Docked },
        ],
        operationalState: operationalState ?? RvcOperationalState.OperationalState.Docked,
        operationalError: operationalError ?? { errorStateId: RvcOperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' },
      },
    );
    return this;
  }
}
import {
  RUN_MODE_IDLE,
  RUN_MODE_CLEANING,
  RUN_MODE_MAPPING,
  statusToRunMode,
  statusToOperationalState,
  errorCodeToMatterError,
  batteryToChargeLevel,
} from './stateMapping.js';
import {
  buildSupportedCleanModes,
  matterModeToPreset,
  planRoomClean,
  preRunMopGuard,
  validateCleanMode,
  type CleanModeCapabilities,
} from './roombaCleanMode.js';
import {
  advanceProgressEntries,
  computeCurrentAreaProgress,
  createMissionProgress,
  finalizeProgressEntries,
  formatProgressLog,
  updateAreaProgress,
  type MissionProgressEntry,
} from './missionProgress.js';
import {
  applyRootNodeIdentityOverride,
  parseHardwareVersion,
  parseSoftwareVersion,
  type RootNodeIdentityOverride,
} from './rootNodeIdentity.js';

// Run modes. `Mapping` triggers a training mission where the robot explores the
// floor without actually cleaning — used to build/refine the persistent map.
// Supported on every dorita980-compatible Roomba that has a pmap (j-series, s-series).
const SUPPORTED_RUN_MODES: RvcRunMode.ModeOption[] = [
  { label: 'Idle', mode: RUN_MODE_IDLE, modeTags: [{ value: RvcRunMode.ModeTag.Idle }] },
  { label: 'Cleaning', mode: RUN_MODE_CLEANING, modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }] },
  { label: 'Mapping', mode: RUN_MODE_MAPPING, modeTags: [{ value: RvcRunMode.ModeTag.Mapping }] },
];

// Operational states.
// NOTE: `operationalStateLabel` is only allowed for manufacturer-specific IDs (128-191),
// not for the standard IDs used below — so we omit it.
const SUPPORTED_OP_STATES: RvcOperationalState.OperationalStateStruct[] = [
  { operationalStateId: RvcOperationalState.OperationalState.Stopped },
  { operationalStateId: RvcOperationalState.OperationalState.Running },
  { operationalStateId: RvcOperationalState.OperationalState.Paused },
  { operationalStateId: RvcOperationalState.OperationalState.Error },
  { operationalStateId: RvcOperationalState.OperationalState.SeekingCharger },
  { operationalStateId: RvcOperationalState.OperationalState.Charging },
  { operationalStateId: RvcOperationalState.OperationalState.Docked },
];


export class RoombaDevice {
  public readonly device: RoboticVacuumCleaner;
  /**
   * Per-area mission progress (Matter ServiceArea PROG feature). Maintained
   * alongside `currentArea` — kept in sync with selectedAreas and flushed to
   * the `progress` attribute on every transition. Written to Matter as a
   * `ProgressStruct[]` where each entry is `{areaId, status}`.
   *
   * State machine per entry:
   *   - Pending: selected but the robot hasn't reached it yet.
   *   - Operating: robot is currently in this area (matches `currentArea`).
   *   - Completed: robot has moved past the area (sqft-advance heuristic, or
   *     mission end with no error).
   *   - Skipped: iRobot-app "Skip this room" fired, mission errored partway
   *     through, or user cancelled while the area was pending.
   */
  private missionProgress: MissionProgressEntry[] = [];
  private endpointActive = false;
  private readonly deviceName: string;
  private readonly serialNumber: string;
  private readonly serverMode: boolean;
  private readonly rooms: RoombaRoomConfig[];
  private readonly maps: RoombaMapConfig[];
  private readonly pmapId: string | undefined;
  private readonly userPmapvId: string | undefined;
  private readonly roomCleanDurationMs: number;
  private readonly roomCleanSqft: number;
  /** Matter areaIds currently selected by the controller (from `selectAreas`). */
  private selectedAreas: number[] = [];
  /** Wall-clock time the current multi-room mission started; fallback advance signal. */
  private missionStartMs: number | undefined;
  /** Sqft cleaned at mission start; used for sqft-delta based advance (primary signal). */
  private missionStartSqft: number | undefined;
  /**
   * Highest selectedAreas index we've reached this mission. Skip commands advance
   * us decisively (e.g. room 1 → room 2); the time-based fallback must never drag
   * us back to a room we've already left. This ratchet enforces monotonic progress.
   */
  private missionMaxIndex = 0;

  private readonly family: RoombaFamily;
  private readonly iosAllRoomsWorkaround: boolean;
  private readonly exposeRobotNetworkInfo: boolean;
  private readonly overrideRobotNetworkInterfaces: boolean;
  private readonly disableRootCustomizations: boolean;
  private readonly useExtendedBasicInformation: boolean;
  /** Most recent RvcCleanMode the controller asked for. Checked at startCleaning time. */
  private pendingCleanMode: number | undefined;

  constructor(
    private readonly connection: RoombaConnection,
    private readonly log: AnsiLogger,
    serialNumber: string,
    rooms: RoombaRoomConfig[] | undefined,
    serverMode: boolean,
    pmapId?: string,
    userPmapvId?: string,
    roomCleanDurationMinutes?: number,
    roomCleanSqft?: number,
    family: RoombaFamily = 'unknown',
    maps: RoombaMapConfig[] | undefined = undefined,
    cleanCapabilities: CleanModeCapabilities = { multiPass: false, carpetBoost: false },
    iosAllRoomsWorkaround = true,
    exposeRobotNetworkInfo = true,
    overrideRobotNetworkInterfaces = false,
    disableRootCustomizations = false,
    useExtendedBasicInformation = false,
  ) {
    this.iosAllRoomsWorkaround = iosAllRoomsWorkaround;
    this.exposeRobotNetworkInfo = exposeRobotNetworkInfo;
    this.overrideRobotNetworkInterfaces = overrideRobotNetworkInterfaces;
    this.disableRootCustomizations = disableRootCustomizations;
    this.useExtendedBasicInformation = useExtendedBasicInformation;
    this.serverMode = serverMode;
    this.rooms = rooms ?? [];
    this.maps = maps ?? [];
    this.pmapId = pmapId;
    this.userPmapvId = userPmapvId;
    this.roomCleanDurationMs = Math.max(1, roomCleanDurationMinutes ?? 10) * 60_000;
    this.roomCleanSqft = Math.max(1, roomCleanSqft ?? 75);
    this.family = family;
    const supportedCleanModes = buildSupportedCleanModes(family, cleanCapabilities);
    // Prefer a Vacuum-tagged mode as the initial current value — matches what
    // every Roomba ships with when the bin is installed. For mop-only robots
    // fall back to the first (Mop) entry.
    const initialCleanMode =
      supportedCleanModes.find((m) => m.modeTags?.some((t) => t.value === RvcCleanMode.ModeTag.Vacuum))?.mode ??
      supportedCleanModes[0].mode;
    this.deviceName = connection.getDeviceName();
    this.serialNumber = serialNumber;

    const supportedAreas = buildSupportedAreas(rooms, maps);
    const supportedMaps = buildSupportedMaps(maps);
    // CurrentArea must reference a valid id in supportedAreas (or null); pick the first
    // configured area's id so Matter conformance is satisfied no matter what ids the
    // user chose.
    const currentArea = supportedAreas[0].areaId;

    // 'server' = independent Matter server node with its own QR/passcode (recommended for
    // RVC in Apple Home / Google Home). 'matter'/undefined = bridged under the aggregator.
    const mode: 'server' | 'matter' | undefined = serverMode ? 'server' : undefined;

    this.device = new RoombaVacuumCleaner(
      this.deviceName,
      serialNumber,
      mode,
      RUN_MODE_IDLE,
      SUPPORTED_RUN_MODES,
      initialCleanMode,
      supportedCleanModes,
      undefined, // currentPhase
      undefined, // phaseList
      RvcOperationalState.OperationalState.Docked,
      SUPPORTED_OP_STATES,
      supportedAreas,
      [], // selectedAreas
      currentArea,
      supportedMaps,
    );

    this.configureCommandHandlers();
    this.listenForStateUpdates();
  }

  /**
   * Apply identifying metadata (vendor, model, firmware) to the BridgedDeviceBasicInformation
   * cluster that Matterbridge adds when wrapping the device in the bridge aggregator.
   * Should be called BEFORE registering the device with Matterbridge.
   */
  applyIdentity(info: RoombaInfo, vendorName: string, modelOverride?: string): void {
    const model = modelOverride || info.sku || 'Roomba';
    const swNum = parseSoftwareVersion(info.softwareVer);
    const hwNum = parseHardwareVersion(info.hardwareVer);
    try {
      if (this.serverMode) {
        // Server mode: the device IS its own Matter server, so the controller reads
        // BasicInformation from this endpoint (not BridgedDeviceBasicInformation).
        // Matterbridge also requires productId to be set for server-mode endpoints —
        // `createDefaultBridgedDeviceBasicInformationClusterServer` clears it, so we
        // must NOT call that helper in server mode.
        this.device.createDefaultBasicInformationClusterServer(
          this.deviceName,
          this.serialNumber,
          0xfff1,
          vendorName,
          0x8000,
          model,
          swNum,
          info.softwareVer,
          hwNum,
          info.hardwareVer,
        );
      } else {
        // Bridged mode: the controller reads BridgedDeviceBasicInformation from the
        // bridged endpoint. Call both so older controllers that read BasicInformation
        // get the right vendor/model too.
        this.device.createDefaultBasicInformationClusterServer(
          this.deviceName,
          this.serialNumber,
          0xfff1,
          vendorName,
          0x8000,
          model,
          swNum,
          info.softwareVer,
          hwNum,
          info.hardwareVer,
        );
        this.device.createDefaultBridgedDeviceBasicInformationClusterServer(
          this.deviceName,
          this.serialNumber,
          0xfff1,
          vendorName,
          model,
          swNum,
          info.softwareVer,
          hwNum,
          info.hardwareVer,
        );
      }
      this.log.info(
        `Applied identity to ${this.deviceName}: vendor=${vendorName} model=${model} sw=${info.softwareVer} hw=${info.hardwareVer}`,
      );
      this.log.debug(
        `  Endpoint fields now: vendorName="${this.device.vendorName}" productName="${this.device.productName}" productId=${this.device.productId} softwareVersionString="${this.device.softwareVersionString}" uniqueId="${this.device.uniqueId}" mode=${this.serverMode ? 'server' : 'bridged'}`,
      );
      // Stash the values we want on the root node — they'll be pushed via
      // overrideRootNodeIdentity() AFTER matterbridge creates the server node, since
      // matterbridge's createServerNodeContext hardcodes softwareVersion to its OWN
      // version (e.g. 3.7.4) regardless of what we set on the endpoint.
      this.pendingRootOverride = {
        vendorName,
        productName: model,
        softwareVersion: swNum,
        softwareVersionString: info.softwareVer,
        hardwareVersion: hwNum,
        hardwareVersionString: info.hardwareVer,
        // Extra BasicInformation fields — these surface in HA's "Matter Info"
        // pane and Google Home device details; without them Google Home shows
        // "Hardware version: Unknown" even with hardwareVersionString set.
        partNumber: info.sku,
        productLabel: model,
        serialNumber: this.serialNumber,
        // Vacuum's own network details (MAC + SSID). Used to populate
        // NetworkCommissioning.Networks[] with the ROBOT's Wi-Fi, not the
        // Matterbridge host's — which is what HA's "Matter Info" actually
        // wants to show.
        robotMac: info.network.mac,
        robotSsid: info.network.ssid,
      };
    } catch (err) {
      this.log.warn(`Failed to apply device identity: ${err}`);
    }
  }

  private pendingRootOverride?: RootNodeIdentityOverride;

  async overrideRootNodeIdentity(): Promise<void> {
    if (!this.serverMode || !this.pendingRootOverride) return;
    await applyRootNodeIdentityOverride(
      this.device,
      this.pendingRootOverride,
      {
        deviceName: this.deviceName,
        disableRootCustomizations: this.disableRootCustomizations,
        useExtendedBasicInformation: this.useExtendedBasicInformation,
        exposeRobotNetworkInfo: this.exposeRobotNetworkInfo,
        overrideRobotNetworkInterfaces: this.overrideRobotNetworkInterfaces,
      },
      this.log,
    );
  }

  private configureCommandHandlers(): void {
    // Identify: make the robot beep
    this.device.addCommandHandler('identify', async () => {
      this.log.info(`Identify requested for ${this.connection.getDeviceName()}`);
      try {
        await this.connection.find();
      } catch (err) {
        this.log.warn(`Failed to identify robot: ${err}`);
      }
    });

    // RvcRunMode: change run mode (start/stop cleaning).
    // If the controller has called `selectAreas` with one or more rooms, start a
    // room-targeted clean via the dorita980 `cleanRoom` command — otherwise a whole-home
    // clean. Roomba requires pmapId + userPmapvId for room cleans; if those aren't in
    // the config the room path degrades to a whole-home clean with a log warning.
    // RvcRunMode.changeToMode: start / stop / begin mapping run.
    // Fully-qualified name because the short key 'changeToMode' also targets
    // ModeSelect and would collide with RvcCleanMode.changeToMode (whose mode
    // ids 1-4 overlap with our run-mode ids numerically).
    this.device.addCommandHandler('RvcRunMode.changeToMode', async ({ request }) => {
      const newMode = request.newMode;
      this.log.info(`RvcRunMode.changeToMode requested: ${newMode}`);
      try {
        if (newMode === RUN_MODE_CLEANING) {
          const status = this.connection.getStatus();
          if (status.paused) {
            await this.connection.resume();
          } else {
            await this.startCleaning();
          }
        } else if (newMode === RUN_MODE_MAPPING) {
          this.log.info('Starting mapping / training run');
          await this.connection.train();
        } else if (newMode === RUN_MODE_IDLE) {
          await this.connection.stop();
        }
      } catch (err) {
        this.log.warn(`Failed to change run mode: ${err}`);
      }
    });

    // RvcCleanMode.changeToMode: record which clean mode the controller wants.
    // Matterbridge computes the actual ChangeToModeResponse internally (based on
    // supportedModes) and doesn't accept a return value from the handler — so
    // we can't cleanly reject "Mop on a bin-installed swappable" at this layer.
    // Instead we remember the pending mode, and gate it in startCleaning() so
    // the user sees the denial + reason when they actually press Clean.
    this.device.addCommandHandler('RvcCleanMode.changeToMode', async ({ request }) => {
      const newMode = request.newMode;
      this.pendingCleanMode = newMode;
      this.log.info(`RvcCleanMode.changeToMode requested: ${newMode}`);
      const denial = this.validateCleanMode(newMode);
      if (denial) {
        // Log only — matterbridge's cluster server will have already accepted
        // the mode change by the time we get here. The denial is surfaced at
        // startCleaning time if the user proceeds to press Clean.
        this.log.warn(`Clean mode ${newMode} currently unavailable: ${denial.statusText}`);
      }
    });

    // ServiceArea: record which rooms the controller wants cleaned. The actual
    // clean command is sent once the controller transitions RvcRunMode to Cleaning.
    //
    // Matter spec §1.17.7.1.1: `newAreas=[]` means "unconstrained" (clean
    // everywhere). iOS Home's room picker uses this when the user picks "All
    // Rooms" — but then re-renders the ticked-rooms UI from the SelectedAreas
    // attribute and shows *only the first configured room* ticked (looks like a
    // client UI bug; macOS Home renders the same empty-list attribute as "All
    // Rooms" correctly). Workaround: when newAreas is empty, internally treat
    // it as "whole-home" (startCleaning will dispatch `clean()` not
    // `cleanRoom()`), but mirror back the FULL list of configured areaIds to
    // the attribute so iOS Home's UI matches user intent.
    this.device.addCommandHandler('selectAreas', async ({ request }) => {
      const newAreas = (request.newAreas ?? []) as number[];
      this.selectedAreas = [...newAreas];
      this.log.info(`selectAreas requested: [${newAreas.join(', ')}]`);
      const useWorkaround =
        this.iosAllRoomsWorkaround && newAreas.length === 0 && this.rooms.length > 0;
      const mirrorValue = useWorkaround
        ? this.rooms.map((r) => r.areaId)
        : this.selectedAreas;
      try {
        this.device.setAttribute('serviceArea', 'selectedAreas', mirrorValue, this.log);
      } catch (err) {
        this.log.debug(`Failed to mirror selectedAreas: ${err}`);
      }
    });

    // ServiceArea.SkipArea: not wired up yet. Matterbridge's
    // `MatterbridgeServiceAreaServer` only forwards `selectAreas` to the plugin
    // command handler; `skipArea` would need an upstream addition to
    // CommandHandlerDataMap + the server override. Dorita980 also doesn't expose
    // a `skip()` method, so the downstream half is missing too. In the meantime,
    // skip commands from the iRobot app ARE detected via `lastCommand`
    // observations and flow through `handleRegionsSkipped` → currentArea advance
    // — which covers the user-facing path today.

    // RvcOperationalState: pause, resume, goHome
    this.device.addCommandHandler('pause', async () => {
      this.log.info('Pause requested');
      try {
        await this.connection.pause();
      } catch (err) {
        this.log.warn(`Failed to pause: ${err}`);
      }
    });

    this.device.addCommandHandler('resume', async () => {
      this.log.info('Resume requested');
      try {
        await this.connection.resume();
      } catch (err) {
        this.log.warn(`Failed to resume: ${err}`);
      }
    });

    this.device.addCommandHandler('goHome', async () => {
      this.log.info('Go home requested');
      try {
        // Some Roomba firmwares auto-resume a paused mission when the robot reaches
        // the dock — it bounces off, completes, redocks, loops. Sending `stop()`
        // first cancels the active/paused mission so the subsequent `dock()` results
        // in a clean single-dock with no mission to resume.
        const status = this.connection.getStatus();
        if (status.running || status.paused) {
          this.log.debug('goHome: mission active, stopping before dock');
          try {
            await this.connection.stop();
          } catch (err) {
            this.log.debug(`goHome: stop() returned ${err}; continuing to dock anyway`);
          }
          // Brief settle time so the robot processes the stop before we tell it to dock.
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        await this.connection.dock();
      } catch (err) {
        this.log.warn(`Failed to dock: ${err}`);
      }
    });
  }

  private validateCleanMode(newMode: number): { status: number; statusText: string } | null {
    return validateCleanMode(newMode, this.family, this.connection.getStatus().installedTool);
  }

  private preRunMopGuard(mode: number): { errorStateId: number; statusText: string } | null {
    return preRunMopGuard(mode, this.family, this.connection.getStatus(), this.robotHasSeenTank);
  }

  /**
   * Decide between a whole-home and a room-targeted clean based on the current
   * `selectedAreas`. Called when the controller transitions RvcRunMode -> Cleaning.
   */
  private async startCleaning(): Promise<void> {
    // Gate against tool-mismatch: swappable robots can't do Mop with the bin
    // installed or Vacuum with the mop reservoir installed. Throw early so the
    // user sees a helpful message in the log and Matter's RvcOperationalState
    // stays in whatever state it was, rather than going Running on a no-op clean.
    if (this.pendingCleanMode !== undefined) {
      const denial = this.validateCleanMode(this.pendingCleanMode);
      if (denial) {
        this.log.error(
          `Cannot start clean: selected clean mode ${this.pendingCleanMode} is unavailable — ${denial.statusText}`,
        );
        throw new Error(denial.statusText);
      }

      // Pre-run mop/water guard (Matter 1.4 §7.4.7.1 ErrorStateEnum 68-71).
      // For any mop-involving mode on a combo or mop-only robot, surface
      // MopCleaningPadMissing / WaterTankMissing / WaterTankEmpty as an
      // OperationalError + event BEFORE dispatching the clean — so the
      // controller shows a meaningful reason and the robot never starts a
      // doomed mission. Roomba firmware itself will raise these eventually
      // mid-run but by then the user is confused.
      const mopGuard = this.preRunMopGuard(this.pendingCleanMode);
      if (mopGuard) {
        this.log.error(
          `Cannot start mop/combo clean: ${mopGuard.statusText} (Matter errorStateId=${mopGuard.errorStateId})`,
        );
        // Surface the error state before throwing so Apple Home shows the
        // right icon/notification rather than a generic failure. Setting the
        // attribute is enough — matter.js's OperationalStateServer auto-emits
        // the `operationalError` event (payload `{ errorState }`) on the
        // attribute change, so we must NOT also trigger it manually (double
        // event + wrong payload shape).
        try {
          const payload = { errorStateId: mopGuard.errorStateId, errorStateLabel: mopGuard.statusText };
          this.device.setAttribute('rvcOperationalState', 'operationalError', payload, this.log);
        } catch (err) {
          this.log.debug(`Pre-run mop-guard error surfacing failed: ${err}`);
        }
        throw new Error(mopGuard.statusText);
      }
      // Apply the Roomba-side cleaning preset (carpet boost + passes) that
      // matches the selected Matter mode. The robot remembers these
      // persistently, so the subsequent `clean()`/`cleanRoom()` picks them up.
      const preset = matterModeToPreset(this.pendingCleanMode);
      if (preset) {
        try {
          this.log.info(`Applying cleaning preset "${preset}" for mode ${this.pendingCleanMode}`);
          await this.connection.applyCleaningPreset(preset);
        } catch (err) {
          this.log.warn(`applyCleaningPreset(${preset}) failed: ${err} (continuing with previous preset)`);
        }
      }
    }

    if (this.selectedAreas.length === 0) {
      // Whole-home clean: clear any stale per-area state from a previous room mission.
      this.log.info('Starting whole-home clean (no areas selected)');
      this.setCurrentArea(null);
      // No per-area progress to report on an unconstrained mission.
      this.missionProgress = [];
      this.flushProgress();
      await this.connection.clean();
      return;
    }
    this.log.info(
      `startCleaning: ${this.selectedAreas.length} area(s) selected: [${this.selectedAreas.join(', ')}]`,
    );

    const plan = planRoomClean(
      this.selectedAreas,
      this.rooms,
      this.maps,
      this.pmapId,
      this.userPmapvId,
      this.deviceName,
    );
    if (plan.warning) {
      this.log.warn(plan.warning);
    }
    if (plan.kind === 'wholeHome') {
      this.setCurrentArea(null);
      await this.connection.clean();
      return;
    }

    this.log.info(
      `Starting room-targeted clean on pmap ${plan.pmapId} for ${plan.regions.length} region(s): ` +
        `${plan.regions.map((r) => r.region_id).join(', ')}`,
    );
    // Snapshot the mission baseline. We cycle currentArea using sqft cleaned
    // (preferred: pauses with the robot during recharge/stuck events) and fall
    // back to wall-clock elapsed when sqft isn't increasing.
    const startStatus = this.connection.getStatus();
    this.missionStartMs = Date.now();
    this.missionStartSqft = startStatus.missionSqft;
    this.missionMaxIndex = 0;
    this.setCurrentArea(this.selectedAreas[0]);
    // Seed PROG: first area Operating, rest Pending. Flushed to Matter in
    // one write so subscribers see the whole mission picture at mission start.
    this.initMissionProgress(this.selectedAreas);
    await this.connection.cleanRoom(plan.pmapId, plan.userPmapvId, plan.regions);
  }

  private advanceCurrentAreaFromProgress(status: RoombaStatus): void {
    const step = computeCurrentAreaProgress(
      status,
      this.selectedAreas,
      this.missionStartSqft,
      this.missionStartMs,
      this.roomCleanSqft,
      this.roomCleanDurationMs,
      this.missionMaxIndex,
    );
    if (!step) return;
    if (step.index > this.missionMaxIndex) this.missionMaxIndex = step.index;
    if (step.targetArea !== this.lastPushed.currentArea) {
      this.log.info(
        `Advancing currentArea to ${step.targetArea} (room ${step.index + 1}/${this.selectedAreas.length}, ${step.signal})`,
      );
      this.setCurrentArea(step.targetArea);
      // PROG: flip rooms before `targetArea` to Completed, `targetArea` to
      // Operating. Preserves any Skipped markers the app-skip handler set.
      this.advanceProgressTo(step.targetArea);
    }
  }

  /**
   * Push the `missionProgress` array to Matter's `ServiceArea.progress`
   * attribute. Swallows errors — on a matterbridge build that doesn't ship
   * the PROG feature-enabled behavior (our `RoombaVacuumCleaner` subclass
   * sets it, but older upstream builds didn't), the attribute doesn't exist
   * and the write is a silent no-op.
   */
  private flushProgress(): void {
    if (!this.endpointActive) return;
    try {
      const value = this.missionProgress.map((p) => ({
        areaId: p.areaId,
        status: p.status,
        totalOperationalTime: null,
        estimatedTime: null,
      }));
      this.device.setAttribute('serviceArea', 'progress', value, this.log);
      if (value.length > 0) {
        this.log.info(formatProgressLog(this.missionProgress));
      }
    } catch (err) {
      this.log.debug(`setAttribute serviceArea.progress failed: ${err}`);
    }
  }

  private initMissionProgress(areaIds: readonly number[]): void {
    this.missionProgress = createMissionProgress(areaIds);
    this.flushProgress();
  }

  private setAreaProgress(areaId: number, status: ServiceArea.OperationalStatus): void {
    const res = updateAreaProgress(this.missionProgress, areaId, status);
    if (!res.changed) return;
    this.missionProgress = res.entries;
    this.flushProgress();
  }

  private advanceProgressTo(areaId: number): void {
    const res = advanceProgressEntries(this.missionProgress, this.selectedAreas, areaId);
    if (!res.changed) return;
    this.missionProgress = res.entries;
    this.flushProgress();
  }

  private finalizeMissionProgress(errored: boolean): void {
    const res = finalizeProgressEntries(this.missionProgress, errored);
    if (!res.changed) return;
    this.missionProgress = res.entries;
    this.flushProgress();
  }

  /**
   * Write the ServiceArea.currentArea attribute. Guarded against errors because
   * some controllers don't include the attribute on all feature sets.
   */
  private setCurrentArea(areaId: number | null): void {
    if (!this.endpointActive) {
      this.lastPushed.currentArea = areaId;
      return;
    }
    if (areaId === this.lastPushed.currentArea) return;
    try {
      this.device.setAttribute('serviceArea', 'currentArea', areaId, this.log);
      this.lastPushed.currentArea = areaId;
    } catch (err) {
      this.log.debug(`Failed to set currentArea=${areaId}: ${err}`);
    }
  }

  private listenForStateUpdates(): void {
    this.connection.on('stateUpdate', (status: RoombaStatus) => {
      this.updateMatterState(status);
    });
    // User pressed "skip room" on the iRobot app — immediately advance currentArea
    // past the skipped region if it matches one we're tracking. This is the most
    // reliable real-time signal for per-region transitions; time-based cycling is
    // only a fallback when no skip is observed.
    this.connection.on('regionsSkipped', (skippedRegionIds: string[]) => {
      this.handleRegionsSkipped(skippedRegionIds);
    });
  }

  /**
   * When the iRobot app fires a skip for a region, advance `currentArea` to the
   * next selected area after the skipped one. If the skipped region isn't in
   * `selectedAreas` at all, it was an iRobot-app-initiated clean outside of
   * Matter's selection — leave state alone.
   */
  private handleRegionsSkipped(skippedRegionIds: string[]): void {
    if (this.selectedAreas.length <= 1) return;
    for (const regionId of skippedRegionIds) {
      const room = this.rooms.find((r) => r.regionId === regionId);
      if (!room) continue;
      const skippedIdx = this.selectedAreas.indexOf(room.areaId);
      if (skippedIdx === -1) continue;
      // Advance to the next selected area after the skipped one (clamped).
      const nextIdx = Math.min(skippedIdx + 1, this.selectedAreas.length - 1);
      // Bump the mission-max ratchet BEFORE writing currentArea so the time-based
      // advance on the same state-update cycle can't regress us back to the skipped
      // room a millisecond later.
      if (nextIdx > this.missionMaxIndex) this.missionMaxIndex = nextIdx;
      const nextArea = this.selectedAreas[nextIdx];
      // PROG: mark the skipped room explicitly before advancing to the next
      // one — otherwise `advanceProgressTo(nextArea)` would overwrite it to
      // Completed (the generic "we moved past this one" inference).
      this.setAreaProgress(room.areaId, ServiceArea.OperationalStatus.Skipped);
      if (nextArea !== this.lastPushed.currentArea) {
        this.log.info(
          `Region ${regionId} skipped; advancing currentArea to ${nextArea} (room ${nextIdx + 1}/${this.selectedAreas.length})`,
        );
        this.setCurrentArea(nextArea);
        this.advanceProgressTo(nextArea);
      }
    }
  }

  /**
   * Mark the underlying Matter endpoint as ready to accept attribute writes.
   * Should be called from the platform's onConfigure() once the server is online.
   */
  markActive(): void {
    this.endpointActive = true;
  }

  /**
   * Flip the `reachable` attribute on BridgedDeviceBasicInformation (bridged
   * mode only). In server mode the endpoint IS the root and has BasicInformation
   * instead — matter.js doesn't enable `reachable` on default BasicInformation,
   * so there's nothing we can write to. Apple Home infers offline state from
   * subscription timeouts instead, which works fine.
   *
   * Safe to call before `markActive()` — we skip the write silently in that
   * case, avoiding the "endpoint inactive" error spam.
   */
  setReachable(reachable: boolean): void {
    if (!this.endpointActive) return;
    // Server mode: bridgedDeviceBasicInformation doesn't exist on the endpoint;
    // writing would throw 'cluster not found'. No-op is the right answer — the
    // fabric layer handles offline detection.
    if (this.serverMode) return;
    try {
      this.device.setAttribute('bridgedDeviceBasicInformation', 'reachable', reachable, this.log);
    } catch (err) {
      this.log.debug(`setReachable(${reachable}) failed: ${err}`);
    }
  }

  /**
   * Cache of last-pushed attribute values so we only call setAttribute when something
   * actually changed. Roomba state messages arrive every ~2s during active cleaning,
   * and matterbridge logs every setAttribute — without a diff here, the log gets
   * spammed with "from X to X" noise.
   */
  private lastPushed: {
    runMode?: number;
    opState?: number;
    errorStateId?: number;
    batteryPct?: number;
    batChargeLevel?: number;
    batChargeState?: number;
    currentArea?: number | null;
  } = {};
  /** Tracks whether the robot was running on the previous state update so we can detect the running→idle transition. */
  private wasActive = false;
  /**
   * Mission-level state carried across state updates so we can synthesize a
   * single `OperationCompletion` event at the running→idle edge with the total
   * elapsed time. Matter 1.4 §7.5.7.2 — this event lets Apple Home (iOS 18.4+)
   * push a "cleaning finished" notification to the user's phone.
   */
  private missionActive = false;
  private missionStartTs = 0;
  private missionLastError = 0;
  /**
   * True once we've seen `tankLevel > 0` at least once — proves the robot has a
   * water tank installed. Without this, we'd spuriously report "Water Tank Empty"
   * for every vacuum-only model (whose tankLvl just never gets set).
   */
  private robotHasSeenTank = false;

  /**
   * Push current Roomba state to the Matter device attributes, skipping writes whose
   * value hasn't changed since the previous push.
   */
  updateMatterState(status: RoombaStatus): void {
    if (!this.endpointActive) return;
    try {
      const runMode = statusToRunMode(status);
      if (runMode !== this.lastPushed.runMode) {
        this.device.setAttribute('rvcRunMode', 'currentMode', runMode, this.log);
        this.lastPushed.runMode = runMode;
      }

      const opState = statusToOperationalState(status);
      if (opState !== this.lastPushed.opState) {
        this.device.setAttribute('rvcOperationalState', 'operationalState', opState, this.log);
        this.lastPushed.opState = opState;
      }

      // Roomba reports bin-full and tank-empty as separate booleans from the
      // numeric errorCode — fold both into the error struct so Apple Home / HA
      // can surface them via the standard RvcOperationalState error notification.
      const errorState = errorCodeToMatterError(status.errorCode, {
        binFull: status.binFull,
        // Only treat tankLvl=0 as "tank empty" on models that have a tank at all
        // (mop-equipped). tankLevel > 0 at least once in a mission proves it.
        tankEmpty: this.robotHasSeenTank && status.tankLevel === 0,
      });
      if (status.tankLevel > 0) this.robotHasSeenTank = true;
      if (errorState.errorStateId !== this.lastPushed.errorStateId) {
        // Setting the attribute is sufficient — matter.js's
        // OperationalStateServer reacts to the `operationalError` attribute
        // change and auto-emits the `operationalError` event (with the
        // spec-correct `{ errorState }` payload) to all subscribers. We used
        // to also call triggerEvent here, but that double-fired the event AND
        // passed the wrong payload shape (bare struct instead of
        // `{ errorState }`), which silently failed at runtime on newer
        // matterbridge ("cluster not found" — the manual path bypasses the
        // reactor) and broke the type-check on matterbridge ≥ 3.9.
        this.device.setAttribute('rvcOperationalState', 'operationalError', errorState, this.log);
        if (errorState.errorStateId !== RvcOperationalState.ErrorState.NoError) {
          this.log.info(
            `Robot error transition: id=${errorState.errorStateId} (Roomba errorCode=${status.errorCode}, binFull=${status.binFull}, tankLevel=${status.tankLevel})`,
          );
        }
        this.lastPushed.errorStateId = errorState.errorStateId;
      }

      // Matter spec: batPercentRemaining is 0-200, representing 0-100% in 0.5% steps
      const batteryPct = Math.min(status.batteryLevel * 2, 200);
      if (batteryPct !== this.lastPushed.batteryPct) {
        this.device.setAttribute('powerSource', 'batPercentRemaining', batteryPct, this.log);
        this.lastPushed.batteryPct = batteryPct;
      }

      const chargeLevel = batteryToChargeLevel(status.batteryLevel);
      if (chargeLevel !== this.lastPushed.batChargeLevel) {
        this.device.setAttribute('powerSource', 'batChargeLevel', chargeLevel, this.log);
        this.lastPushed.batChargeLevel = chargeLevel;
      }

      // Charge state: 0 = Unknown, 1 = IsCharging, 2 = IsAtFullCharge, 3 = IsNotCharging
      let chargeState = 3;
      if (status.charging) {
        chargeState = status.batteryLevel >= 100 ? 2 : 1;
      }
      if (chargeState !== this.lastPushed.batChargeState) {
        this.device.setAttribute('powerSource', 'batChargeState', chargeState, this.log);
        this.lastPushed.batChargeState = chargeState;
      }

      // ServiceArea.currentArea / selectedAreas lifecycle. ONLY act on the
      // running→idle transition, not on every poll while docked — otherwise we
      // race against Apple Home's `selectAreas` (which arrives before `changeToMode`
      // while the robot is still docked) and clear the selection out from under it,
      // causing the mission to fall back to a whole-home clean.
      const isActive = status.running || status.paused;

      // Mission lifecycle tracking — used for OperationCompletion event firing
      // at the running→idle transition. We want the ELAPSED time of the whole
      // mission, not just the current running stretch, so start the timer on
      // the first running edge and only reset at mission end.
      if (!this.missionActive && status.running) {
        this.missionActive = true;
        this.missionStartTs = Date.now();
        this.missionLastError = 0;
      }
      if (this.missionActive && status.errorCode !== 0) {
        // Latch any error we see during the mission — the final state might
        // clear errorCode to 0 before we emit the completion event, but users
        // still want to know "why" the mission ended.
        this.missionLastError = status.errorCode;
      }

      if (this.wasActive && !isActive) {
        // Fire the Matter OperationCompletion event with the total mission time
        // and the final error state. Apple Home (iOS 18.4+) consumes this to
        // push a "cleaning finished" notification. Fired exactly once per
        // mission, at the running→idle edge.
        if (this.missionActive) {
          const totalOperationalTime = Math.round((Date.now() - this.missionStartTs) / 1000);
          const completionErrorCode = errorCodeToMatterError(
            this.missionLastError,
            { binFull: status.binFull },
          ).errorStateId;
          this.device
            .triggerEvent(
              'rvcOperationalState',
              'operationCompletion',
              {
                completionErrorCode,
                totalOperationalTime,
                pausedTime: null,
              },
              this.log,
            )
            .catch((err) => this.log.debug(`triggerEvent operationCompletion failed: ${err}`));
          this.log.info(
            `Mission completed: errorCode=${completionErrorCode} totalOperationalTime=${totalOperationalTime}s`,
          );
          // PROG finalize: mark remaining Operating/Pending areas as Completed
          // (clean finish) or mark Operating → Skipped (error finish). Matches
          // Matter 1.4 §1.17.5.6 semantics — Pending stays Pending on error
          // because "not yet started".
          const errored = completionErrorCode !== RvcOperationalState.ErrorState.NoError;
          this.finalizeMissionProgress(errored);
          this.missionActive = false;
          this.missionLastError = 0;
        }

        if (this.lastPushed.currentArea !== null) {
          this.setCurrentArea(null);
        }
        // Don't clear `selectedAreas` on mission end — Apple Home re-sends
        // `selectAreas` before every subsequent mission so there's no risk of
        // stale selections carrying over. AND clearing triggers the iPhone
        // Home UI regression where empty SelectedAreas renders as "first room
        // ticked" instead of "all rooms". Leaving the attribute alone means
        // the room picker keeps displaying the user's last selection between
        // runs, which is also slightly better UX.
        this.missionStartMs = undefined;
        this.missionStartSqft = undefined;
      } else if (status.running && this.selectedAreas.length > 1) {
        // During an active multi-room mission, advance `currentArea` on each state
        // update so Apple Home's UI progresses from room to room instead of being
        // stuck on the first one. Driven by the robot's cumulative sqft cleaned
        // (or elapsed time when sqft isn't emitted).
        this.advanceCurrentAreaFromProgress(status);
      }
      this.wasActive = isActive;
    } catch (err) {
      this.log.debug(`Error updating Matter state: ${err}`);
    }
  }

  /**
   * Set initial device state on configure.
   */
  initializeState(): void {
    const status = this.connection.getStatus();
    this.updateMatterState(status);
  }
}
