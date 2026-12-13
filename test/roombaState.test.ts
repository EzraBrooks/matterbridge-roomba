import { describe, expect, it } from 'vitest';
import type { RobotState } from 'dorita980';
import type { DiscoveredMap } from '../src/roombaConnection.js';
import {
  buildRoombaInfo,
  buildRoombaStatus,
  classifyRoombaFamily,
  decodeRoombaSsid,
  detectInstalledTool,
  extractSkippedRegions,
  formatStateDeltas,
  mergeDiscoveredRegions,
} from '../src/roombaState.js';

describe('roombaState pure functions', () => {
  it('decodes hex-encoded SSIDs and passes plain strings through safely', () => {
    expect(decodeRoombaSsid('426C756520526162626974')).toBe('Blue Rabbit');
    expect(decodeRoombaSsid('PlainWifi')).toBe('PlainWifi');
    expect(decodeRoombaSsid('000102')).toBe('000102');
    expect(decodeRoombaSsid(undefined)).toBeUndefined();
  });

  it('extracts skipped regions once per command timestamp', () => {
    const state = {
      lastCommand: {
        command: 'skip',
        time: 1000,
        initiator: 'rmtApp',
        regions: [{ region_id: '3', type: 'rid' }],
      },
    } as RobotState;

    expect(extractSkippedRegions(state, undefined)).toEqual({
      skippedRegionIds: ['3'],
      nextLastSkipCommandTime: 1000,
    });
    expect(extractSkippedRegions(state, 1000)).toBeNull();
  });

  it('merges newly discovered map regions without duplicating existing ones', () => {
    const maps = new Map<string, DiscoveredMap>();
    const state = {
      lastCommand: {
        command: 'start',
        time: 2000,
        initiator: 'rmtApp',
        pmap_id: 'map-1',
        user_pmapv_id: 'v1',
        regions: [
          { region_id: '3', type: 'rid' },
          { region_id: '4', type: 'zid' },
        ],
      },
    } as RobotState;

    const first = mergeDiscoveredRegions(maps, state, undefined, 12345);
    expect(first?.roomsInMission.newRegionIds).toEqual(['3', '4']);
    expect(first?.roomsDiscovered?.[0].regions).toHaveLength(2);
    expect(mergeDiscoveredRegions(maps, state, 2000, 12345)).toBeNull();
  });

  it('deduplicates formatted state delta log lines across heartbeats', () => {
    const sigs = {};
    const state = {
      cleanMissionStatus: { cycle: 'clean', phase: 'run', mssnM: 3, error: 0, nMssn: 10, notReady: 0 },
      sku: 'c755020',
    } as RobotState;

    expect(formatStateDeltas(state, sigs)).toHaveLength(2);
    expect(formatStateDeltas(state, sigs)).toEqual([]);
  });

  it('classifies robot families, tools, info, and status purely from RobotState', () => {
    const comboState = {
      name: 'Combo',
      sku: 'c755020',
      softwareVer: 'stingray+24.29.5',
      subModSwVer: { mobBtl: '4.1' },
      tankLvl: 100,
      mopReady: { tankPresent: true },
      bin: { present: true, full: false },
      batPct: 88,
      cleanMissionStatus: { cycle: 'clean', phase: 'stop', error: 0, mssnM: 5, nMssn: 1, notReady: 0 },
      cap: { multiPass: 1, floorTypeDetect: 1 },
      wlcfg: { ssid: '54686F6E6B696E67' },
    } as unknown as RobotState;

    expect(classifyRoombaFamily(comboState)).toBe('combo');
    expect(detectInstalledTool(comboState)).toEqual({
      binInstalled: true,
      mopInstalled: true,
      padFaulted: false,
    });
    expect(buildRoombaInfo(comboState, { blid: 'abc' })).toMatchObject({
      sku: 'c755020',
      hardwareVer: 'c755020 (bootloader 4.1)',
      network: { ssid: 'Thonking' },
      capabilities: { multiPass: true, carpetBoost: true },
    });
    expect(buildRoombaStatus(comboState, { blid: 'abc' })).toMatchObject({
      running: false,
      paused: true,
      batteryLevel: 88,
      phase: 'stop',
      cycle: 'clean',
    });
  });
});
