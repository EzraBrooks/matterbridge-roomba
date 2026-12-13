import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnsiLogger } from 'matterbridge/logger';
import { RoombaConnection, type RoombaUpdate } from '../src/roombaConnection.js';

function createSilentLogger(): AnsiLogger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as AnsiLogger;
}

describe('RoombaConnection async update stream and p-queue refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces updates across watchUpdates while preserving skippedRegionIds and exits on disconnect', async () => {
    const conn = new RoombaConnection(
      { name: 'Combo', blid: 'test-blid', password: 'pw', ipAddress: '127.0.0.1' },
      createSilentLogger(),
    );
    const internals = conn as unknown as {
      connected: boolean;
      mergeState: (state: Record<string, unknown>) => RoombaUpdate;
      publishUpdate: (update: RoombaUpdate) => void;
    };
    internals.connected = true;

    const received: RoombaUpdate[] = [];
    const consumer = (async () => {
      for await (const update of conn.watchUpdates()) {
        received.push(update);
      }
    })();

    // Let watchUpdates register its watcher before publishing.
    await Promise.resolve();

    // Two back-to-back updates before the consumer wakes coalesce into one update,
    // retaining the latest status while preserving skippedRegionIds.
    internals.publishUpdate(
      internals.mergeState({
        cleanMissionStatus: { phase: 'run', cycle: 'clean', error: 0 },
        lastCommand: { command: 'skip', time: 100, initiator: 'rmtApp', regions: [{ region_id: '3', type: 'rid' }] },
      }),
    );
    internals.publishUpdate(
      internals.mergeState({
        cleanMissionStatus: { phase: 'stop', cycle: 'clean', error: 0 },
        batPct: 77,
      }),
    );

    await Promise.resolve();
    await Promise.resolve();
    conn.disconnect();
    await consumer;

    expect(received).toHaveLength(1);
    expect(received[0].skippedRegionIds).toEqual(['3']);
    expect(received[0].status).toMatchObject({ paused: true, batteryLevel: 77 });
  });

  it('resolves waitForStatus on matching update and rejects on abort or disconnect', async () => {
    const conn = new RoombaConnection(
      { name: 'Combo', blid: 'test-blid', password: 'pw', ipAddress: '127.0.0.1' },
      createSilentLogger(),
    );
    const internals = conn as unknown as {
      connected: boolean;
      mergeState: (state: Record<string, unknown>) => RoombaUpdate;
      publishUpdate: (update: RoombaUpdate) => void;
    };
    internals.connected = true;
    internals.mergeState({ cleanMissionStatus: { phase: 'run', cycle: 'clean', error: 0 } });

    const waiting = conn.waitForStatus((s) => !s.running);
    await Promise.resolve();
    internals.publishUpdate(internals.mergeState({ cleanMissionStatus: { phase: 'stop', cycle: 'clean', error: 0 } }));
    await expect(waiting).resolves.toMatchObject({ paused: true, running: false });

    const ac = new AbortController();
    const abortedWait = conn.waitForStatus((s) => s.running, ac.signal);
    await Promise.resolve();
    ac.abort(new Error('cancelled'));
    await expect(abortedWait).rejects.toThrow(/cancelled/);

    const disconnectWait = conn.waitForStatus((s) => s.running);
    await Promise.resolve();
    conn.disconnect();
    await expect(disconnectWait).rejects.toThrow(/disconnected/);
  });

  it('coalesces concurrent refreshState calls and enforces the p-queue 8s timeout', async () => {
    vi.useFakeTimers();
    let resolveState!: (value: Record<string, unknown>) => void;
    const getRobotState = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveState = resolve;
        }),
    );

    const conn = new RoombaConnection(
      { name: 'Combo', blid: 'test-blid', password: 'pw', ipAddress: '127.0.0.1' },
      createSilentLogger(),
    );
    const internals = conn as unknown as {
      robot: { getRobotState: typeof getRobotState; removeAllListeners: () => void; end: () => void };
      connected: boolean;
      refreshState: () => Promise<void>;
    };
    internals.robot = { getRobotState, removeAllListeners: vi.fn(), end: vi.fn() };
    internals.connected = true;

    const p1 = internals.refreshState();
    const p2 = internals.refreshState();
    expect(getRobotState).toHaveBeenCalledTimes(1);

    resolveState({ cleanMissionStatus: { phase: 'run', cycle: 'clean', error: 0 }, batPct: 90 });
    await Promise.all([p1, p2]);

    // Next call hangs -> p-queue 8s timeout settles it cleanly.
    getRobotState.mockImplementationOnce(() => new Promise<Record<string, unknown>>(() => undefined));
    const hung = internals.refreshState();
    await vi.advanceTimersByTimeAsync(8_000);
    await hung;
    expect(getRobotState).toHaveBeenCalledTimes(2);
  });
});
