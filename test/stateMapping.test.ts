import { describe, expect, it } from 'vitest';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import type { AnsiLogger } from 'matterbridge/logger';
import { RoombaConnection, type RoombaStatus } from '../src/roombaConnection.js';
import {
  RUN_MODE_CLEANING,
  RUN_MODE_IDLE,
  RUN_MODE_MAPPING,
  statusToOperationalState,
  statusToRunMode,
} from '../src/stateMapping.js';

function makeStatus(overrides: Partial<RoombaStatus> = {}): RoombaStatus {
  return {
    running: false,
    charging: false,
    docked: false,
    docking: false,
    paused: false,
    stuck: false,
    batteryLevel: 100,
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

function createSilentLogger(): AnsiLogger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as AnsiLogger;
}

function statusFromRobotState(cleanMissionStatus: Record<string, unknown>, batPct = 100): RoombaStatus {
  const conn = new RoombaConnection(
    { name: 'Combo', blid: 'test-blid', password: 'test-password', ipAddress: '127.0.0.1' },
    createSilentLogger(),
  );
  (conn as unknown as { latestState: Record<string, unknown> }).latestState = {
    cleanMissionStatus,
    batPct,
  };
  return conn.getStatus();
}

describe('RoombaConnection.getStatus', () => {
  it('marks charge, recharge, and evac phases as docked', () => {
    expect(statusFromRobotState({ phase: 'charge', cycle: 'none' }, 80)).toMatchObject({
      charging: true,
      docked: true,
      paused: false,
    });
    expect(statusFromRobotState({ phase: 'recharge', cycle: 'clean' }, 45)).toMatchObject({
      charging: true,
      docked: true,
      paused: false,
    });
    expect(statusFromRobotState({ phase: 'evac', cycle: 'dock' }, 100)).toMatchObject({
      charging: false,
      docked: true,
      paused: false,
    });
  });

  it('distinguishes paused mid-mission from off-dock stopped', () => {
    expect(statusFromRobotState({ phase: 'stop', cycle: 'clean' }, 72)).toMatchObject({
      paused: true,
      docked: false,
      running: false,
    });
    expect(statusFromRobotState({ phase: 'stop', cycle: 'quick' }, 72)).toMatchObject({
      paused: true,
      docked: false,
      running: false,
    });
    expect(statusFromRobotState({ phase: 'stop', cycle: 'none' }, 72)).toMatchObject({
      paused: false,
      docked: false,
      running: false,
    });
  });
});

describe('statusToRunMode', () => {
  it('keeps RunMode in Cleaning while paused so Matter exposes goHome and resume', () => {
    expect(statusToRunMode(makeStatus({ paused: true, cycle: 'clean', phase: 'stop' }))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(makeStatus({ paused: true, cycle: 'train', phase: 'stop' }))).toBe(RUN_MODE_MAPPING);
  });

  it('maps running and idle states cleanly', () => {
    expect(statusToRunMode(makeStatus({ running: true, cycle: 'clean', phase: 'run' }))).toBe(RUN_MODE_CLEANING);
    expect(statusToRunMode(makeStatus({ running: true, cycle: 'train', phase: 'run' }))).toBe(RUN_MODE_MAPPING);
    expect(statusToRunMode(makeStatus({ docking: true, cycle: 'dock', phase: 'hmUsrDock' }))).toBe(RUN_MODE_IDLE);
    expect(statusToRunMode(makeStatus({ docked: true, charging: true, cycle: 'none', phase: 'charge' }))).toBe(
      RUN_MODE_IDLE,
    );
  });
});

describe('statusToOperationalState', () => {
  it('maps off-dock stop (phase=stop, cycle=none) to Stopped rather than Docked', () => {
    const status = statusFromRobotState({ phase: 'stop', cycle: 'none' }, 75);
    expect(statusToOperationalState(status)).toBe(RvcOperationalState.OperationalState.Stopped);
  });

  it('maps docked states according to charging and battery level', () => {
    expect(
      statusToOperationalState(makeStatus({ docked: true, charging: true, batteryLevel: 85, phase: 'charge' })),
    ).toBe(RvcOperationalState.OperationalState.Charging);
    expect(
      statusToOperationalState(makeStatus({ docked: true, charging: true, batteryLevel: 100, phase: 'charge' })),
    ).toBe(RvcOperationalState.OperationalState.Docked);
    expect(
      statusToOperationalState(makeStatus({ docked: true, charging: false, batteryLevel: 100, phase: 'evac' })),
    ).toBe(RvcOperationalState.OperationalState.Docked);
  });

  it('maps paused, seeking charger, and error states accurately', () => {
    expect(statusToOperationalState(makeStatus({ paused: true, phase: 'stop', cycle: 'clean' }))).toBe(
      RvcOperationalState.OperationalState.Paused,
    );
    expect(statusToOperationalState(makeStatus({ docking: true, phase: 'hmUsrDock' }))).toBe(
      RvcOperationalState.OperationalState.SeekingCharger,
    );
    expect(statusToOperationalState(makeStatus({ stuck: true, phase: 'stuck' }))).toBe(
      RvcOperationalState.OperationalState.Error,
    );
  });
});
