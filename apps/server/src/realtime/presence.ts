import { AFK_AFTER_MS, type PresenceStatus, type PresenceUpdate } from '@chat/shared';

/**
 * In-memory presence state machine (single server process). Tracks every connected socket
 * (= open tab) per user with the time of its last interaction:
 * - online:  at least one tab active within `afkAfterMs`
 * - afk:     tabs open, all idle for longer than `afkAfterMs`
 * - offline: no tabs
 *
 * Each mutating call returns the user's status change, or null if the announced status is the
 * same. Time is passed in, so the machine is deterministic in tests.
 */
export class PresenceTracker {
  /** userId → socketId → last activity (ms epoch). Users without sockets are absent. */
  private readonly tabs = new Map<number, Map<string, number>>();
  /** Last status announced per user; absent = offline. */
  private readonly announced = new Map<number, Exclude<PresenceStatus, 'offline'>>();

  constructor(private readonly afkAfterMs = AFK_AFTER_MS) {}

  /** A tab connected; `lastActivity` may be in the past (the tab reports how long it was idle). */
  connect(userId: number, socketId: string, lastActivity: number, now: number): PresenceUpdate | null {
    let userTabs = this.tabs.get(userId);
    if (!userTabs) this.tabs.set(userId, (userTabs = new Map()));
    userTabs.set(socketId, Math.min(lastActivity, now));
    return this.settle(userId, now);
  }

  /** The user interacted with a tab. */
  activity(userId: number, socketId: string, now: number): PresenceUpdate | null {
    const userTabs = this.tabs.get(userId);
    if (!userTabs?.has(socketId)) return null;
    userTabs.set(socketId, now);
    return this.settle(userId, now);
  }

  disconnect(userId: number, socketId: string, now: number): PresenceUpdate | null {
    const userTabs = this.tabs.get(userId);
    if (!userTabs?.delete(socketId)) return null;
    if (userTabs.size === 0) this.tabs.delete(userId);
    return this.settle(userId, now);
  }

  /** Time-driven transitions (online → AFK); call every second or so. */
  sweep(now: number): PresenceUpdate[] {
    const changes: PresenceUpdate[] = [];
    for (const userId of this.tabs.keys()) {
      const change = this.settle(userId, now);
      if (change) changes.push(change);
    }
    return changes;
  }

  status(userId: number, now: number): PresenceStatus {
    const userTabs = this.tabs.get(userId);
    if (!userTabs) return 'offline';
    for (const last of userTabs.values()) {
      if (now - last <= this.afkAfterMs) return 'online';
    }
    return 'afk';
  }

  private settle(userId: number, now: number): PresenceUpdate | null {
    const status = this.status(userId, now);
    const before = this.announced.get(userId) ?? 'offline';
    if (status === before) return null;
    if (status === 'offline') this.announced.delete(userId);
    else this.announced.set(userId, status);
    return { userId, status };
  }
}
