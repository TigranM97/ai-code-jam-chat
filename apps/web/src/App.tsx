import {
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useMatch,
  useNavigate,
  useParams,
} from 'react-router';
import { useEffect } from 'react';
import { GENERAL_ROOM, unreadLabel, type ChatSummary } from '@chat/shared';
import { useCurrentUser, useLogout, useMeQuery } from './auth';
import { useChats, useChatsSync, useInvitations, useUnreadSync, wasLeftOnPurpose } from './chats';
import { Contacts } from './contacts/Contacts';
import { useFriends, useFriendsSync } from './friends';
import { PrivateRooms } from './rooms/PrivateRooms';
import { Account } from './pages/Account';
import { ForgotPasswordPage, LoginPage, RegisterPage, ResetPasswordPage } from './pages/AuthPages';
import { Sessions } from './pages/Sessions';
import { ChatView } from './chat/ChatView';
import { MemberList } from './chat/MemberList';
import { ProfileMenu } from './ProfileMenu';
import { RoomCatalog } from './rooms/RoomCatalog';
import { Sidebar } from './sidebar/Sidebar';
import { SocketProvider } from './socket';
import { BrandMark } from './theme';

/** `/chats/:chatId` → that chat; `/` → `general`. Unknown or no-longer-accessible ids go home. */
function ChatRoute({ chats }: { chats: ChatSummary[] }) {
  const { chatId } = useParams();
  const location = useLocation();
  const fallback = chats.find((c) => c.name === GENERAL_ROOM) ?? chats[0];
  if (chatId === undefined) {
    return fallback ? (
      <Navigate to={`/chats/${fallback.id}`} replace state={location.state as unknown} />
    ) : (
      <EmptyState />
    );
  }
  const chat = chats.find((c) => String(c.id) === chatId);
  if (!chat) {
    if (wasLeftOnPurpose(Number(chatId))) return <Navigate to="/" replace />;
    // Deleted, banned, left in another tab, or never accessible.
    const state: NoticeState = {
      notice: 'That chat is not available: it was deleted or you no longer have access.',
    };
    return <Navigate to="/" replace state={state} />;
  }
  return <ChatView key={chat.id} chat={chat} />;
}

interface NoticeState {
  notice?: string;
}

/** One-shot notice passed through router state (e.g. after losing access to a room). */
function Notice() {
  const location = useLocation();
  const navigate = useNavigate();
  const notice = (location.state as NoticeState | null)?.notice;
  if (!notice) return null;
  return (
    <div className="notice" role="status" data-testid="notice">
      {notice}
      <button
        type="button"
        className="icon"
        aria-label="Dismiss"
        onClick={() => void navigate(location.pathname, { replace: true, state: null })}
      >
        ✕
      </button>
    </div>
  );
}

function EmptyState() {
  return <div className="loading">You are not in any room yet. Browse public rooms or create one.</div>;
}

function Home() {
  const logout = useLogout();
  const chats = useChats();
  useChatsSync();
  const chatId = useMatch('/chats/:chatId')?.params.chatId;
  const list = chats.data?.chats;
  const current = list?.find((c) => String(c.id) === chatId);
  useUnreadSync(current?.id ?? null);
  const totalUnread = list?.reduce((n, c) => n + (c.id === current?.id ? 0 : c.unread), 0) ?? 0;
  useEffect(() => {
    document.title = totalUnread > 0 ? `(${unreadLabel(totalUnread)}) Chat` : 'Chat';
  }, [totalUnread]);
  const pendingInvites = useInvitations().data?.invitations.length ?? 0;
  useFriendsSync();
  const friendRequests = useFriends().data?.incoming.length ?? 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <BrandMark />
        <nav className="topnav" aria-label="Main">
          <NavLink to="/rooms">Public Rooms</NavLink>
          <NavLink to="/private">
            Private Rooms
            {pendingInvites > 0 && (
              <span className="badge" data-testid="invitation-count" aria-label={`${pendingInvites} pending`}>
                {pendingInvites}
              </span>
            )}
          </NavLink>
          <NavLink to="/contacts">
            Contacts
            {friendRequests > 0 && (
              <span
                className="badge"
                data-testid="friend-request-count"
                aria-label={`${friendRequests} friend requests`}
              >
                {friendRequests}
              </span>
            )}
          </NavLink>
          <NavLink to="/sessions">Sessions</NavLink>
        </nav>
        <ProfileMenu />
        <button
          type="button"
          className="secondary"
          onClick={() => logout.mutate()}
          disabled={logout.isPending}
        >
          Sign out
        </button>
      </header>
      <Notice />
      <main className="chat-main">
        {list ? (
          <>
            <Routes>
              <Route path="rooms" element={<RoomCatalog />} />
              <Route path="private" element={<PrivateRooms chats={list} />} />
              <Route path="contacts" element={<Contacts />} />
              <Route path="sessions" element={<Sessions />} />
              <Route path="account" element={<Account />} />
              <Route path="chats/:chatId" element={<ChatRoute chats={list} />} />
              <Route path="*" element={<ChatRoute chats={list} />} />
            </Routes>
            <div className="side-column">
              <Sidebar chats={list} current={current} />
              {current && <MemberList key={`members-${current.id}`} chat={current} />}
            </div>
          </>
        ) : chats.isError ? (
          <div className="loading" role="alert">
            Could not load chats.{' '}
            <button type="button" onClick={() => void chats.refetch()}>
              Retry
            </button>
          </div>
        ) : (
          <div className="loading">Loading…</div>
        )}
      </main>
    </div>
  );
}

/** Loading / server-unreachable states while the `me` query resolves; null once it has. */
function AuthPending() {
  const me = useMeQuery();
  if (me.isError && me.data === undefined) {
    return (
      <div className="loading" role="alert">
        Can’t reach the server.{' '}
        <button type="button" onClick={() => void me.refetch()} disabled={me.isFetching}>
          Retry
        </button>
      </div>
    );
  }
  return me.data === undefined ? <div className="loading">Loading…</div> : null;
}

/** Renders children only for signed-in users; otherwise redirects to /login. */
function RequireAuth() {
  const user = useCurrentUser();
  if (user === undefined) return <AuthPending />;
  return user ? (
    <SocketProvider>
      <Outlet />
    </SocketProvider>
  ) : (
    <Navigate to="/login" replace />
  );
}

/** Login/register pages: signed-in users are sent to the app. */
function GuestOnly() {
  const user = useCurrentUser();
  if (user === undefined) return <AuthPending />;
  return user ? <Navigate to="/" replace /> : <Outlet />;
}

export function App() {
  return (
    <Routes>
      <Route element={<GuestOnly />}>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      </Route>
      {/* Works signed in or not: the link comes from an email. */}
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route element={<RequireAuth />}>
        <Route path="*" element={<Home />} />
      </Route>
    </Routes>
  );
}
