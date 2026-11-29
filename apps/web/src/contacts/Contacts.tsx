import { useState, type FormEvent } from 'react';
import {
  FRIEND_REQUEST_TEXT_MAX,
  friendRequestSchema,
  type FriendDto,
  type PresenceStatus,
  type UserRef,
} from '@chat/shared';
import { useOpenDm } from '../chats';
import { errorsFrom, Field, validate, type Fields } from '../forms';
import {
  useAnswerFriendRequest,
  useBanUser,
  useFriends,
  useRemoveFriend,
  useSendFriendRequest,
  useUnbanUser,
  useUserBans,
} from '../friends';
import { Modal } from '../Modal';
import { errorText, toast } from '../toast';

export const STATUS_LABEL: Record<PresenceStatus, string> = {
  online: 'online',
  afk: 'AFK',
  offline: 'offline',
};

/** Username + optional note; also used from the room member list (§2.3.2). */
function FriendRequestForm({ username, onDone }: { username?: string; onDone?: () => void }) {
  const send = useSendFriendRequest();
  const [local, setLocal] = useState<Fields | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const server = errorsFrom(send.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const values = { username: String(fd.get('username') ?? ''), text: String(fd.get('text') ?? '') };
    const errs = validate(friendRequestSchema, values);
    setLocal(errs);
    setSent(null);
    if (errs) return;
    const name = values.username.trim();
    send.mutate(values, {
      onSuccess: ({ result }) => {
        setSent(
          result === 'friends' ? `You and ${name} are now friends.` : `Friend request sent to ${name}.`,
        );
        if (!username) form.reset();
      },
    });
  }

  return (
    <form className="modal-form" onSubmit={onSubmit} noValidate data-testid="friend-request-form">
      {username ? (
        <input type="hidden" name="username" value={username} />
      ) : (
        <Field label="Username" name="username" autoComplete="off" error={fields.username} />
      )}
      <Field
        label="Message (optional)"
        name="text"
        multiline
        maxLength={FRIEND_REQUEST_TEXT_MAX}
        error={fields.text}
      />
      {!local && (server.form ?? (username && fields.username)) && (
        <div className="form-error" role="alert">
          {server.form ?? fields.username}
        </div>
      )}
      {sent && (
        <div className="form-success" role="status">
          {sent}
        </div>
      )}
      <div className="modal-actions">
        {onDone && (
          <button type="button" className="secondary" onClick={onDone}>
            Close
          </button>
        )}
        <button type="submit" disabled={send.isPending || (!!username && !!sent)}>
          Send request
        </button>
      </div>
    </form>
  );
}

export function AddFriendDialog({ username, onClose }: { username: string; onClose: () => void }) {
  return (
    <Modal title={`Add ${username} as a friend`} onClose={onClose}>
      <FriendRequestForm username={username} onDone={onClose} />
    </Modal>
  );
}

function RemoveFriendDialog({ friend, onClose }: { friend: FriendDto; onClose: () => void }) {
  const remove = useRemoveFriend();
  return (
    <Modal title={`Remove ${friend.username}?`} onClose={onClose}>
      <div className="modal-form">
        <p className="modal-text">{friend.username} will be removed from your contacts.</p>
        {remove.error && (
          <div className="form-error" role="alert">
            {errorsFrom(remove.error).form}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="danger"
            disabled={remove.isPending}
            onClick={() => remove.mutate(friend.id, { onSuccess: onClose })}
          >
            Remove friend
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** §2.3.5: ends the friendship and blocks all contact until lifted. */
function BanUserDialog({ user, onClose }: { user: UserRef; onClose: () => void }) {
  const ban = useBanUser();
  return (
    <Modal title={`Ban ${user.username}?`} onClose={onClose}>
      <div className="modal-form">
        <p className="modal-text">
          You will stop being friends, and neither of you will be able to send the other friend requests,
          invitations or personal messages. Your message history stays readable but frozen. You can lift the
          ban later.
        </p>
        {ban.error && (
          <div className="form-error" role="alert">
            {errorsFrom(ban.error).form}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="danger"
            disabled={ban.isPending}
            onClick={() => ban.mutate(user.id, { onSuccess: onClose })}
          >
            Ban user
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Friend list with presence, pending requests both ways, "add a friend" and bans (§2.3). */
export function Contacts() {
  const query = useFriends();
  const bans = useUserBans();
  const answer = useAnswerFriendRequest();
  const unban = useUnbanUser();
  const openDm = useOpenDm();
  const [removing, setRemoving] = useState<FriendDto | null>(null);
  const [banning, setBanning] = useState<UserRef | null>(null);
  const data = query.data;

  return (
    <section className="page-card catalog" aria-labelledby="contacts-title">
      <header className="catalog-head">
        <h2 id="contacts-title">Contacts</h2>
      </header>

      <h3 className="section-title">Add a friend</h3>
      <div className="contacts-add">
        <FriendRequestForm />
      </div>

      {query.isError && (
        <p className="form-error" role="alert">
          Could not load contacts.
        </p>
      )}

      {data && data.incoming.length > 0 && (
        <>
          <h3 className="section-title">Friend requests</h3>
          <ul className="catalog-list" data-testid="incoming-requests">
            {data.incoming.map((r) => (
              <li key={r.id} data-testid="incoming-request" data-username={r.user.username}>
                <div className="catalog-main">
                  <div className="catalog-name">{r.user.username}</div>
                  {r.text && <div className="catalog-desc">“{r.text}”</div>}
                </div>
                <button
                  type="button"
                  className="small"
                  disabled={answer.isPending}
                  onClick={() => answer.mutate({ id: r.id, accept: true })}
                >
                  Accept
                </button>
                <button
                  type="button"
                  className="secondary small"
                  disabled={answer.isPending}
                  onClick={() => answer.mutate({ id: r.id, accept: false })}
                >
                  Decline
                </button>
                <button type="button" className="secondary small" onClick={() => setBanning(r.user)}>
                  Ban
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {data && data.outgoing.length > 0 && (
        <>
          <h3 className="section-title">Sent requests</h3>
          <ul className="catalog-list" data-testid="outgoing-requests">
            {data.outgoing.map((r) => (
              <li key={r.id} data-testid="outgoing-request" data-username={r.user.username}>
                <div className="catalog-main">
                  <div className="catalog-name">{r.user.username}</div>
                  <div className="catalog-desc">Waiting for confirmation{r.text && ` · “${r.text}”`}</div>
                </div>
                <button
                  type="button"
                  className="secondary small"
                  disabled={answer.isPending}
                  onClick={() => answer.mutate({ id: r.id, accept: false })}
                >
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {answer.error && (
        <p className="form-error" role="alert">
          {errorsFrom(answer.error).form}
        </p>
      )}

      <h3 className="section-title">Friends</h3>
      {data?.friends.length === 0 && <p className="muted">No friends yet.</p>}
      <ul className="catalog-list" data-testid="friends">
        {data?.friends.map((f) => (
          <li key={f.id} data-testid="friend" data-username={f.username} data-status={f.status}>
            <span
              className={`presence-dot ${f.status}`}
              role="img"
              aria-label={STATUS_LABEL[f.status]}
              title={STATUS_LABEL[f.status]}
            />
            <div className="catalog-main">
              <div className="catalog-name">{f.username}</div>
            </div>
            <button
              type="button"
              className="small"
              disabled={openDm.isPending}
              onClick={() =>
                openDm.mutate(f.id, {
                  onError: (err) =>
                    toast.error(errorText(err, `Could not open the chat with ${f.username}.`)),
                })
              }
            >
              Message
            </button>
            <button type="button" className="secondary small" onClick={() => setRemoving(f)}>
              Remove
            </button>
            <button type="button" className="secondary small" onClick={() => setBanning(f)}>
              Ban
            </button>
          </li>
        ))}
      </ul>

      {bans.data && bans.data.bans.length > 0 && (
        <>
          <h3 className="section-title">Banned users</h3>
          <ul className="catalog-list" data-testid="user-bans">
            {bans.data.bans.map((b) => (
              <li key={b.user.id} data-testid="user-ban" data-username={b.user.username}>
                <div className="catalog-main">
                  <div className="catalog-name">{b.user.username}</div>
                  <div className="catalog-desc">Banned {new Date(b.createdAt).toLocaleDateString()}</div>
                </div>
                <button
                  type="button"
                  className="secondary small"
                  disabled={unban.isPending}
                  onClick={() =>
                    unban.mutate(b.user.id, {
                      onSuccess: () => toast.success(`${b.user.username} is no longer banned.`),
                      onError: (err) => toast.error(errorText(err, `Could not unban ${b.user.username}.`)),
                    })
                  }
                >
                  Unban
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {removing && <RemoveFriendDialog friend={removing} onClose={() => setRemoving(null)} />}
      {banning && <BanUserDialog user={banning} onClose={() => setBanning(null)} />}
    </section>
  );
}
