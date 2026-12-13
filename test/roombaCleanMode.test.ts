import { describe, expect, it } from 'vitest';
import { RvcOperationalState } from 'matterbridge/matter/clusters';
import {
  buildSupportedCleanModes,
  matterModeToPreset,
  planRoomClean,
  preRunMopGuard,
  validateCleanMode,
} from '../src/roombaCleanMode.js';
import {
  CLEAN_MODE_DEEP_CLEAN,
  CLEAN_MODE_MAX,
  CLEAN_MODE_MOP,
  CLEAN_MODE_QUICK,
  CLEAN_MODE_VACUUM,
  CLEAN_MODE_VACUUM_THEN_MOP,
} from '../src/stateMapping.js';

describe('cleanMode pure helpers', () => {
  it('builds capability-gated clean modes by robot family', () => {
    const vacuumOnly = buildSupportedCleanModes('vacuum', { multiPass: false, carpetBoost: false });
    expect(vacuumOnly.map((m) => m.mode)).toEqual([CLEAN_MODE_VACUUM]);

    const comboFull = buildSupportedCleanModes('combo', { multiPass: true, carpetBoost: true });
    expect(comboFull.map((m) => m.mode)).toEqual([
      CLEAN_MODE_VACUUM,
      CLEAN_MODE_QUICK,
      CLEAN_MODE_MAX,
      CLEAN_MODE_DEEP_CLEAN,
      CLEAN_MODE_MOP,
      CLEAN_MODE_VACUUM_THEN_MOP,
    ]);
  });

  it('validates tool/pad preconditions for swappable and combo robots', () => {
    expect(
      validateCleanMode(CLEAN_MODE_MOP, 'swappable', { binInstalled: true, mopInstalled: false, padFaulted: false }),
    ).toMatchObject({ status: 3 });

    expect(
      validateCleanMode(CLEAN_MODE_VACUUM_THEN_MOP, 'combo', {
        binInstalled: true,
        mopInstalled: true,
        padFaulted: true,
      }),
    ).toMatchObject({ status: 3 });

    expect(
      preRunMopGuard(
        CLEAN_MODE_MOP,
        'combo',
        { installedTool: { binInstalled: true, mopInstalled: false, padFaulted: false }, tankLevel: 0 },
        false,
      ),
    ).toMatchObject({ errorStateId: RvcOperationalState.ErrorState.WaterTankMissing });
  });

  it('plans room cleans and filters cross-map selections cleanly', () => {
    const plan = planRoomClean(
      [1, 2],
      [
        { areaId: 1, regionId: 'r1', name: 'Kitchen', mapId: 1 },
        { areaId: 2, regionId: 'r2', name: 'Upstairs', mapId: 2 },
      ],
      [
        { mapId: 1, name: 'Main', pmapId: 'pmap-1', userPmapvId: 'v1' },
        { mapId: 2, name: 'Upstairs', pmapId: 'pmap-2', userPmapvId: 'v2' },
      ],
      undefined,
      undefined,
      'Combo',
    );
    expect(plan).toMatchObject({
      kind: 'roomClean',
      pmapId: 'pmap-1',
      regions: [{ region_id: 'r1', type: 'rid' }],
    });
    expect(plan.warning).toContain('spans multiple maps');
  });

  it('maps Matter vacuum modes to Roomba presets', () => {
    expect(matterModeToPreset(CLEAN_MODE_VACUUM)).toBe('auto');
    expect(matterModeToPreset(CLEAN_MODE_QUICK)).toBe('quick');
    expect(matterModeToPreset(CLEAN_MODE_MAX)).toBe('max');
    expect(matterModeToPreset(CLEAN_MODE_DEEP_CLEAN)).toBe('deep');
    expect(matterModeToPreset(CLEAN_MODE_MOP)).toBeNull();
  });
});
