import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnsiLogger } from 'matterbridge/logger';
import { RoombaConnection } from '../src/roombaConnection.js';

function createSilentLogger(): AnsiLogger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as AnsiLogger;
}

describe('RoombaConnection refresh hardening', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('deduplicates concurrent refreshState calls into a single in-flight request', async () => {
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

    // Subsequent call after completion starts a fresh request.
    void internals.refreshState();
    expect(getRobotState).toHaveBeenCalledTimes(2);
  });

  it('times out a hung getRobotState call and clears post-command refresh timers on disconnect', async () => {
    vi.useFakeTimers();
    const getRobotState = vi.fn(() => new Promise<Record<string, unknown>>(() => undefined));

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

    const refreshPromise = internals.refreshState();
    await vi.advanceTimersByTimeAsync(8_000);
    await refreshPromise;

    // requestRefresh scheduled and cancelled cleanly by disconnect() before firing.
    conn.requestRefresh(1500);
    conn.disconnect();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getRobotState).toHaveBeenCalledTimes(1);
  });
});
