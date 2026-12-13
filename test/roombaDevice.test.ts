import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import type { AnsiLogger } from 'matterbridge/logger';
import type { RoombaConnection, RoombaStatus } from '../src/roombaConnection.js';
import { CLEAN_MODE_VACUUM_THEN_MOP, RUN_MODE_CLEANING } from '../src/stateMapping.js';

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

const { RoombaDevice } = await import('../src/roombaDevice.js');

function makeStatus(overrides: Partial<RoombaStatus> = {}): RoombaStatus {
  return {
    running: false,
    charging: false,
    docking: false,
    paused: false,
    stuck: false,
    batteryLevel: 80,
    binFull: false,
    tankLevel: 0,
    phase: 'charge',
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

async function flushMicrotasks(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('RoombaDevice command queue, fail-loud validation, and lifecycle', () => {
  afterEach(() => {
    registeredHandlers.clear();
    setAttributeCalls.length = 0;
    mockAttributes.clear();
    vi.useRealTimers();
  });

  it('fails loudly synchronously when disconnected or mop pre-flight fails', async () => {
    const conn = new MockRoombaConnection(makeStatus({ charging: true, phase: 'charge', cycle: 'none' }));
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
    await registeredHandlers.get('RvcCleanMode.changeToMode')!({ request: { newMode: CLEAN_MODE_VACUUM_THEN_MOP } });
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

  it('serializes commands via p-queue without blocking Matter handlers or dropping duplicates', async () => {
    const conn = new MockRoombaConnection(makeStatus({ charging: false, phase: 'stop', cycle: 'none' }));
    let resolveFirstDock!: () => void;
    conn.dock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstDock = resolve;
        }),
    );
    new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);

    const ret = registeredHandlers.get('goHome')!({ request: {} });
    expect(ret).toBeUndefined();
    await flushMicrotasks();
    expect(conn.dock).toHaveBeenCalledTimes(1);

    // Second request executes strictly after the first completes (never silently dropped).
    registeredHandlers.get('goHome')!({ request: {} });
    await flushMicrotasks();
    expect(conn.dock).toHaveBeenCalledTimes(1);

    resolveFirstDock();
    await flushMicrotasks();
    expect(conn.dock).toHaveBeenCalledTimes(2);
  });

  it('ignores transitional heartbeats right after changeToMode(Cleaning) and reconciles on failure', async () => {
    const conn = new MockRoombaConnection(makeStatus({ charging: true, phase: 'charge', cycle: 'none' }));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();
    dev.initializeState();
    setAttributeCalls.length = 0;

    registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } });
    mockAttributes.set('rvcRunMode.currentMode', RUN_MODE_CLEANING);
    mockAttributes.set('rvcOperationalState.operationalState', RvcOperationalState.OperationalState.Running);

    // Pre-clean heartbeat does not bounce Matter back while waking up.
    conn.emit('stateUpdate', conn.status);
    expect(setAttributeCalls.filter((c) => c.attribute === 'operationalState')).toEqual([]);

    await flushMicrotasks();
    expect(conn.clean).toHaveBeenCalledTimes(1);

    conn.status = makeStatus({ running: true, charging: false, phase: 'run', cycle: 'clean' });
    conn.emit('stateUpdate', conn.status);
    expect(setAttributeCalls.filter((c) => c.attribute === 'operationalState')).toEqual([]);

    // Failure on subsequent clean immediately reconciles state back to Docked/Charging.
    conn.clean.mockRejectedValueOnce(new Error('mqtt offline'));
    conn.status = makeStatus({ charging: true, batteryLevel: 100, phase: 'charge', cycle: 'none' });
    registeredHandlers.get('RvcRunMode.changeToMode')!({ request: { newMode: RUN_MODE_CLEANING } });
    mockAttributes.set('rvcRunMode.currentMode', RUN_MODE_CLEANING);
    mockAttributes.set('rvcOperationalState.operationalState', RvcOperationalState.OperationalState.Running);
    await flushMicrotasks();

    expect(setAttributeCalls).toContainEqual({
      cluster: 'rvcOperationalState',
      attribute: 'operationalState',
      value: RvcOperationalState.OperationalState.Docked,
    });
  });

  it('diffs against live endpoint attributes so already-matching Matterbridge state is not rewritten', () => {
    const conn = new MockRoombaConnection(makeStatus({ charging: true, phase: 'charge', cycle: 'none' }));
    const dev = new RoombaDevice(conn as unknown as RoombaConnection, createSilentLogger(), 'serial-1', undefined, true);
    dev.markActive();
    dev.initializeState();
    setAttributeCalls.length = 0;

    mockAttributes.set('rvcRunMode.currentMode', RUN_MODE_CLEANING);
    mockAttributes.set('rvcOperationalState.operationalState', RvcOperationalState.OperationalState.Running);

    conn.status = makeStatus({ running: true, phase: 'run', cycle: 'clean' });
    conn.emit('stateUpdate', conn.status);

    expect(setAttributeCalls.filter((c) => c.attribute === 'currentMode' || c.attribute === 'operationalState')).toEqual(
      [],
    );
  });

  it('detaches listeners and cancels pending command waits on destroy()', async () => {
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

    await vi.advanceTimersByTimeAsync(5_000);
    expect(conn.dock).not.toHaveBeenCalled();
  });
});
