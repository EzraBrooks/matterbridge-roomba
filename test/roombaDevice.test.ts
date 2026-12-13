import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RvcCleanMode, RvcOperationalState } from 'matterbridge/matter/clusters';
import type { AnsiLogger } from 'matterbridge/logger';
import type { RoombaConnection, RoombaStatus } from '../src/roombaConnection.js';
import { CLEAN_MODE_VACUUM_AND_MOP, RUN_MODE_CLEANING, RUN_MODE_IDLE } from '../src/stateMapping.js';

type CommandHandler = (data: { request: Record<string, unknown> }) => Promise<void> | void;

const registeredHandlers = new Map<string, CommandHandler>();

const setAttributeCalls: Array<{ cluster: string; attribute: string; value: unknown }> = [];
const mockAttributes = new Map<string, unknown>();

vi.mock('matterbridge/devices', () => {
  class MockRoboticVacuumCleaner {
    behaviors = { require: vi.fn() };
    addCommandHandler(command: string, handler: CommandHandler) {
      registeredHandlers.set(command, handler);
    }
    setAttribute = vi.fn((cluster: string, attribute: string, value: unknown) => {
      mockAttributes.set(`${cluster}.${attribute}`, value);
      setAttributeCalls.push({ cluster, attribute, value });
    });
    getAttribute = vi.fn((cluster: string, attribute: string) => mockAttributes.get(`${cluster}.${attribute}`));
    triggerEvent = vi.fn().mockResolvedValue(undefined);
    createDefaultBasicInformationClusterServer = vi.fn();
    createDefaultBridgedDeviceBasicInformationClusterServer = vi.fn();
  }
  return {
    RoboticVacuumCleaner: MockRoboticVacuumCleaner,
    MatterbridgeRvcOperationalStateServer: {},
  };
});

vi.mock('matterbridge', () => ({
  MatterbridgeServiceAreaServer: {
    with: () => ({}),
  },
}));

const { RoombaDevice, buildSupportedCleanModes } = await import('../src/roombaDevice.js');

function makeStatus(overrides: Partial<RoombaStatus> = {}): RoombaStatus {
  return {
    running: false,
    charging: false,
    docked: false,
    docking: false,
    paused: false,
    stuck: false,
    batteryLevel: 80,
    binFull: false,
    tankLevel: 0,
    phase: 'stop',
    errorCode: 0,
    cycle: 'none',
    name: 'Combo',
    missionSqft: 0,
    missionElapsedMin: 0,
    avgMissionMin: 0,
    installedTool: { binInstalled: true, mopInstalled: true, padFaulted: false },
    ...overrides,
  };
}

class MockRoombaConnection extends EventEmitter {
  status: RoombaStatus;
  pause = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  resume = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  stop = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  dock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  clean = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  train = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  find = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  applyCleaningPreset = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  requestRefresh = vi.fn<(delayMs?: number) => void>();
  isConnected = vi.fn(() => true);

  constructor(initialStatus: RoombaStatus) {
    super();
    this.status = initialStatus;
  }

  getStatus(): RoombaStatus {
    return this.status;
  }

  getDeviceName(): string {
    return 'Combo';
  }
}

function createSilentLogger(): AnsiLogger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as AnsiLogger;
}

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('RoombaDevice command handlers', () => {
  afterEach(() => {
    registeredHandlers.clear();
    setAttributeCalls.length = 0;
    mockAttributes.clear();
    vi.useRealTimers();
  });

  it('calls dock() directly without calling stop() when goHome is invoked while paused', async () => {
    const conn = new MockRoombaConnection(makeStatus({ paused: true, phase: 'stop', cycle: 'clean' }));
    new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);

    const handler = registeredHandlers.get('goHome');
    expect(handler).toBeDefined();

    // Handler must return immediately so Matter Invoke does not block.
    const ret = handler!({ request: {} });
    expect(ret).toBeUndefined();

    await flushMicrotasks();

    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.pause).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
    expect(conn.requestRefresh).toHaveBeenCalledWith(1500);
  });

  it('calls dock() directly when goHome is invoked in off-dock Stopped state', async () => {
    const conn = new MockRoombaConnection(makeStatus({ paused: false, docked: false, phase: 'stop', cycle: 'none' }));
    new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);

    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();

    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
  });

  it('pauses first, waits until not running, then calls dock() when goHome is invoked while running', async () => {
    vi.useFakeTimers();
    const conn = new MockRoombaConnection(makeStatus({ running: true, phase: 'run', cycle: 'clean' }));
    new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);

    let pauseResolved = false;
    conn.pause.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            pauseResolved = true;
            resolve();
          }, 500);
        }),
    );

    const goHomeResult = registeredHandlers.get('goHome')!({ request: {} });
    expect(goHomeResult).toBeUndefined();
    expect(pauseResolved).toBe(false);

    // Advance past pause() completion; still running until Roomba emits stop.
    await vi.advanceTimersByTimeAsync(500);
    expect(pauseResolved).toBe(true);
    expect(conn.pause).toHaveBeenCalledTimes(1);
    expect(conn.dock).not.toHaveBeenCalled();
    expect(conn.stop).not.toHaveBeenCalled();

    // Roomba reports phase=stop, cycle=clean -> dock() fires immediately.
    conn.status = makeStatus({ running: false, paused: true, phase: 'stop', cycle: 'clean' });
    conn.emit('stateUpdate', conn.status);
    await flushMicrotasks();

    expect(conn.dock).toHaveBeenCalledTimes(1);
    expect(conn.requestRefresh).toHaveBeenCalledWith(1500);
  });

  it('sends the robot home rather than stranding it on stop() on RvcRunMode.changeToMode(Idle)', async () => {
    const conn = new MockRoombaConnection(makeStatus({ paused: true, phase: 'stop', cycle: 'clean' }));
    new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);

    registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_IDLE } });
    await flushMicrotasks();

    expect(conn.stop).not.toHaveBeenCalled();
    expect(conn.dock).toHaveBeenCalledTimes(1);
  });

  it('ignores transitional stop/paused heartbeats right after changeToMode(Cleaning) until running', async () => {
    const conn = new MockRoombaConnection(makeStatus({ docked: false, phase: 'stop', cycle: 'none' }));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();
    dev.initializeState();
    setAttributeCalls.length = 0;

    registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } });

    // Pre-clean Stopped heartbeat arriving on the same tick does not revert Running -> Stopped.
    conn.emit('stateUpdate', conn.status);
    await flushMicrotasks();
    expect(conn.clean).toHaveBeenCalledTimes(1);

    // Transitional startup heartbeat while robot wakes (phase='stop', cycle='clean')
    conn.status = makeStatus({ paused: true, phase: 'stop', cycle: 'clean' });
    conn.emit('stateUpdate', conn.status);

    expect(setAttributeCalls.filter((c) => c.attribute === 'operationalState')).toEqual([]);

    // Once robot enters phase='run', operationalState converges to Running (1).
    conn.status = makeStatus({ running: true, phase: 'run', cycle: 'clean' });
    conn.emit('stateUpdate', conn.status);

    expect(setAttributeCalls).toContainEqual({
      cluster: 'rvcOperationalState',
      attribute: 'operationalState',
      value: RvcOperationalState.OperationalState.Running,
    });
  });

  it('reconciles real stopped state immediately if clean() fails', async () => {
    const conn = new MockRoombaConnection(makeStatus({ docked: false, phase: 'stop', cycle: 'none' }));
    conn.clean.mockRejectedValueOnce(new Error('mqtt offline'));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();
    dev.initializeState();
    setAttributeCalls.length = 0;

    registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } });
    // Matterbridge synchronously transitions endpoint state on changeToMode acceptance.
    mockAttributes.set('rvcRunMode.currentMode', RUN_MODE_CLEANING);
    mockAttributes.set('rvcOperationalState.operationalState', RvcOperationalState.OperationalState.Running);
    await flushMicrotasks(20);

    expect(setAttributeCalls).toContainEqual({
      cluster: 'rvcOperationalState',
      attribute: 'operationalState',
      value: RvcOperationalState.OperationalState.Stopped,
    });
  });

  it('exposes Vacuum & Mop with only Vacuum and Mop tags for combo robots', () => {
    const modes = buildSupportedCleanModes('combo', { multiPass: true, carpetBoost: true });
    const comboMode = modes.find((m) => m.mode === CLEAN_MODE_VACUUM_AND_MOP);
    expect(comboMode).toEqual({
      label: 'Vacuum & Mop',
      mode: CLEAN_MODE_VACUUM_AND_MOP,
      modeTags: [
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Mop },
      ],
    });
  });

  it('diffs against live endpoint attributes so already-matching Matterbridge state is not rewritten', () => {
    const conn = new MockRoombaConnection(makeStatus({ docked: false, phase: 'stop', cycle: 'none' }));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();
    dev.initializeState();
    setAttributeCalls.length = 0;

    // Simulate Matterbridge mutating currentMode and operationalState synchronously on command.
    mockAttributes.set('rvcRunMode.currentMode', RUN_MODE_CLEANING);
    mockAttributes.set('rvcOperationalState.operationalState', RvcOperationalState.OperationalState.Running);

    conn.status = makeStatus({ running: true, phase: 'run', cycle: 'clean' });
    conn.emit('stateUpdate', conn.status);

    expect(setAttributeCalls.filter((c) => c.attribute === 'currentMode' || c.attribute === 'operationalState')).toEqual(
      [],
    );
  });

  it('detaches listeners and cancels pending pause-wait timers on destroy()', async () => {
    vi.useFakeTimers();
    const conn = new MockRoombaConnection(makeStatus({ running: true, phase: 'run', cycle: 'clean' }));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();

    expect(conn.listenerCount('stateUpdate')).toBe(1);
    expect(conn.listenerCount('regionsSkipped')).toBe(1);

    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();

    dev.destroy();

    expect(conn.listenerCount('stateUpdate')).toBe(0);
    expect(conn.listenerCount('regionsSkipped')).toBe(0);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(conn.dock).not.toHaveBeenCalled();
  });

  it('fails loudly synchronously when disconnected or mop pre-flight fails', async () => {
    const conn = new MockRoombaConnection(makeStatus({ docked: false, phase: 'stop', cycle: 'none' }));
    conn.isConnected.mockReturnValue(false);
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();

    expect(() => registeredHandlers.get('goHome')!({ request: {} })).toThrow(/not connected/);
    expect(() => registeredHandlers.get('pause')!({ request: {} })).toThrow(/not connected/);
    expect(() =>
      registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } }),
    ).toThrow(/not connected/);

    conn.isConnected.mockReturnValue(true);
    conn.status = makeStatus({
      installedTool: { binInstalled: true, mopInstalled: false, padFaulted: true },
    });
    const comboDev = new RoombaDevice(
      conn as unknown as RoombaConnection,
      createSilentLogger(),
      'serial-2',
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      'combo',
    );
    comboDev.markActive();
    await registeredHandlers.get('RvcCleanMode.changeToMode')!({ request: { newMode: CLEAN_MODE_VACUUM_AND_MOP } });
    expect(() =>
      registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } }),
    ).toThrow(/Mop pad is missing/);

    conn.status = makeStatus({
      installedTool: { binInstalled: true, mopInstalled: false, padFaulted: false },
    });
    expect(() =>
      registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } }),
    ).toThrow(/Water tank is not installed/);
    expect(conn.clean).not.toHaveBeenCalled();
  });

  it('aborts superseded pause-wait on resume and fails loudly on goHome pause timeout', async () => {
    vi.useFakeTimers();
    const conn = new MockRoombaConnection(makeStatus({ running: true, phase: 'run', cycle: 'clean' }));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();
    dev.initializeState();
    setAttributeCalls.length = 0;

    // Start goHome, then supersede it with resume before pause completes waiting.
    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();
    expect(conn.pause).toHaveBeenCalledTimes(1);

    registeredHandlers.get('resume')!({ request: {} });
    await flushMicrotasks();
    expect(conn.resume).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(12_000);
    expect(conn.dock).not.toHaveBeenCalled();

    // Now test goHome timing out while robot stays stuck in running phase:
    // dock() must NOT be called blindly, and state reconciles back to Running.
    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();
    mockAttributes.set('rvcOperationalState.operationalState', RvcOperationalState.OperationalState.SeekingCharger);
    setAttributeCalls.length = 0;

    await vi.advanceTimersByTimeAsync(10_500);
    await flushMicrotasks(20);
    expect(conn.dock).not.toHaveBeenCalled();
    expect(setAttributeCalls).toContainEqual({
      cluster: 'rvcOperationalState',
      attribute: 'operationalState',
      value: RvcOperationalState.OperationalState.Running,
    });
  });

  it('serializes duplicate goHome requests instead of silently dropping the second call', async () => {
    const conn = new MockRoombaConnection(makeStatus({ paused: true, phase: 'stop', cycle: 'clean' }));
    let resolveFirstDock!: () => void;
    conn.dock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstDock = resolve;
        }),
    );
    new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);

    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks(15);
    expect(conn.dock).toHaveBeenCalledTimes(1);

    // Second goHome arrives while first dock() promise is still in flight.
    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks(15);
    expect(conn.dock).toHaveBeenCalledTimes(1);

    resolveFirstDock();
    await flushMicrotasks(20);
    expect(conn.dock).toHaveBeenCalledTimes(2);
  });
});
