import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { io, type Socket } from 'socket.io-client';
import {
  ACTIVITY_REPORT_MS,
  SOCKET_UNAUTHORIZED,
  type ClientToServerEvents,
  type PresenceHandshake,
  type ServerToClientEvents,
} from '@chat/shared';
import { markSignedOut, recheckSession } from './auth';

export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface SocketState {
  socket: AppSocket | null;
  connected: boolean;
}

const SocketContext = createContext<SocketState>({ socket: null, connected: false });

/** Interactions that count as "using this tab" for presence (§2.2.2). */
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'];

/** One Socket.IO connection per tab while signed in (cookie-authenticated, same origin). */
export function SocketProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<SocketState>({ socket: null, connected: false });

  useEffect(() => {
    // Opening the tab counts as interaction.
    let lastActivity = Date.now();
    const socket: AppSocket = io({
      withCredentials: true,
      // WebSocket straight away (no polling handshake + upgrade); long-polling only as a fallback.
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      // Evaluated on every (re)connect: a reconnect must not turn an AFK user back online.
      auth: (cb) => cb({ idleMs: Date.now() - lastActivity } satisfies PresenceHandshake),
    });
    const update = () => setState({ socket, connected: socket.connected });
    socket.on('connect', update);
    socket.on('disconnect', update);
    socket.on('session:ended', () => markSignedOut(qc));
    socket.on('connect_error', (err) => {
      // The server refused the session (expired / logged out elsewhere); the socket won't retry.
      if (err.message === SOCKET_UNAUTHORIZED) void recheckSession(qc);
    });
    update();

    // Throttled activity reports: the first interaction after a quiet window goes out right away,
    // later ones in the window are folded into one trailing report.
    let lastSent = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      trailing = undefined;
      lastSent = Date.now();
      if (socket.connected) socket.emit('presence:activity');
    };
    const onActivity = () => {
      lastActivity = Date.now();
      if (trailing) return;
      const wait = lastSent + ACTIVITY_REPORT_MS - lastActivity;
      if (wait <= 0) report();
      else trailing = setTimeout(report, wait);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onActivity();
    };
    for (const type of ACTIVITY_EVENTS) window.addEventListener(type, onActivity, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, onActivity);
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(trailing);
      socket.disconnect();
      setState({ socket: null, connected: false });
    };
  }, [qc]);

  return <SocketContext.Provider value={state}>{children}</SocketContext.Provider>;
}

export function useSocket(): SocketState {
  return useContext(SocketContext);
}
