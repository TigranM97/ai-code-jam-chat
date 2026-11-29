import { describe, expect, it } from 'vitest';
import { PresenceTracker } from '../src/realtime/presence.js';

const AFK = 60_000;
const T0 = 1_000_000;

describe('PresenceTracker', () => {
  it('first tab → online; last tab closed → offline', () => {
    const p = new PresenceTracker(AFK);
    expect(p.status(1, T0)).toBe('offline');
    expect(p.connect(1, 'a', T0, T0)).toEqual({ userId: 1, status: 'online' });
    expect(p.status(1, T0)).toBe('online');
    expect(p.disconnect(1, 'a', T0 + 1)).toEqual({ userId: 1, status: 'offline' });
    expect(p.status(1, T0 + 1)).toBe('offline');
  });

  it('stays online while any tab is open; offline only when all are closed', () => {
    const p = new PresenceTracker(AFK);
    p.connect(1, 'a', T0, T0);
    expect(p.connect(1, 'b', T0, T0)).toBeNull();
    expect(p.disconnect(1, 'a', T0 + 1)).toBeNull();
    expect(p.status(1, T0 + 1)).toBe('online');
    expect(p.disconnect(1, 'b', T0 + 2)).toEqual({ userId: 1, status: 'offline' });
  });

  it('goes AFK only when every tab has been idle for more than a minute', () => {
    const p = new PresenceTracker(AFK);
    p.connect(1, 'a', T0, T0);
    p.connect(1, 'b', T0, T0);
    p.activity(1, 'b', T0 + 30_000);

    expect(p.sweep(T0 + AFK)).toEqual([]); // exactly a minute is not "more than"
    expect(p.sweep(T0 + AFK + 1)).toEqual([]); // tab b is still recent
    expect(p.sweep(T0 + 30_000 + AFK + 1)).toEqual([{ userId: 1, status: 'afk' }]);
    expect(p.sweep(T0 + 30_000 + AFK + 2)).toEqual([]); // announced once
  });

  it('activity in any tab brings an AFK user back online immediately', () => {
    const p = new PresenceTracker(AFK);
    p.connect(1, 'a', T0, T0);
    p.connect(1, 'b', T0, T0);
    p.sweep(T0 + AFK + 1);
    expect(p.status(1, T0 + AFK + 1)).toBe('afk');
    expect(p.activity(1, 'b', T0 + AFK + 5)).toEqual({ userId: 1, status: 'online' });
    expect(p.activity(1, 'a', T0 + AFK + 6)).toBeNull();
  });

  it('a tab that connects already idle does not count as activity', () => {
    const p = new PresenceTracker(AFK);
    expect(p.connect(1, 'a', T0 - 2 * AFK, T0)).toEqual({ userId: 1, status: 'afk' });
    // A second idle tab changes nothing; a fresh one makes the user online.
    expect(p.connect(1, 'b', T0 - 2 * AFK, T0)).toBeNull();
    expect(p.connect(1, 'c', T0, T0)).toEqual({ userId: 1, status: 'online' });
  });

  it('closing the only active tab leaves the user AFK if the others are idle', () => {
    const p = new PresenceTracker(AFK);
    p.connect(1, 'idle', T0 - 2 * AFK, T0);
    p.connect(1, 'active', T0, T0);
    expect(p.disconnect(1, 'active', T0 + 1)).toEqual({ userId: 1, status: 'afk' });
  });

  it('AFK → offline when the last tab closes', () => {
    const p = new PresenceTracker(AFK);
    p.connect(1, 'a', T0, T0);
    p.sweep(T0 + AFK + 1);
    expect(p.disconnect(1, 'a', T0 + AFK + 2)).toEqual({ userId: 1, status: 'offline' });
  });

  it('tracks users independently and ignores unknown sockets', () => {
    const p = new PresenceTracker(AFK);
    p.connect(1, 'a', T0, T0);
    p.connect(2, 'b', T0 + 50_000, T0 + 50_000);
    expect(p.sweep(T0 + AFK + 1)).toEqual([{ userId: 1, status: 'afk' }]);
    expect(p.status(2, T0 + AFK + 1)).toBe('online');
    expect(p.activity(3, 'x', T0)).toBeNull();
    expect(p.disconnect(1, 'nope', T0)).toBeNull();
  });
});
