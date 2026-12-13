import { describe, expect, it } from 'vitest';
import { ServiceArea } from 'matterbridge/matter/clusters';
import {
  advanceProgressEntries,
  computeCurrentAreaProgress,
  createMissionProgress,
  finalizeProgressEntries,
  formatProgressLog,
  updateAreaProgress,
} from '../src/missionProgress.js';
import { parseHardwareVersion, parseSoftwareVersion } from '../src/rootNodeIdentity.js';

describe('missionProgress and version parsers', () => {
  it('advances area index by sqft and enforces monotonic ratchet', () => {
    const step = computeCurrentAreaProgress(
      { missionSqft: 160 },
      [1, 2, 3],
      10,
      1000,
      75,
      600_000,
      0,
      2000,
    );
    expect(step).toMatchObject({ index: 2, targetArea: 3 });

    const ratcheted = computeCurrentAreaProgress(
      { missionSqft: 10 },
      [1, 2, 3],
      10,
      1000,
      75,
      600_000,
      1,
      2000,
    );
    expect(ratcheted).toMatchObject({ index: 1, targetArea: 2 });
  });

  it('transitions ServiceArea progress entries while preserving skipped rooms', () => {
    const initial = createMissionProgress([1, 2, 3]);
    expect(formatProgressLog(initial)).toBe('PROG: area 1=Operating, area 2=Pending, area 3=Pending');

    const skipped = updateAreaProgress(initial, 1, ServiceArea.OperationalStatus.Skipped);
    expect(skipped.changed).toBe(true);

    const advanced = advanceProgressEntries(skipped.entries, [1, 2, 3], 3);
    expect(formatProgressLog(advanced.entries)).toBe('PROG: area 1=Skipped, area 2=Completed, area 3=Operating');

    const finalizedOnError = finalizeProgressEntries(advanced.entries, true);
    expect(formatProgressLog(finalizedOnError.entries)).toBe('PROG: area 1=Skipped, area 2=Completed, area 3=Skipped');
  });

  it('parses Roomba software and hardware versions within Matter bounds', () => {
    expect(parseSoftwareVersion('stingray+24.29.5+2024-11-22')).toBe(242905);
    expect(parseHardwareVersion('c755020')).toBe(7);
    expect(parseHardwareVersion('999999')).toBe(65535);
    expect(parseHardwareVersion('unknown')).toBe(1);
  });
});
