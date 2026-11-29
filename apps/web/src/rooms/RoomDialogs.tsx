import { useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  createRoomSchema,
  inviteSchema,
  ROOM_DESCRIPTION_MAX,
  ROOM_NAME_MAX,
  updateRoomSchema,
  type ChatSummary,
  type RoomVisibility,
} from '@chat/shared';
import { useCreateRoom, useDeleteRoom, useInvite, useLeaveRoom, useUpdateRoom } from '../chats';
import { errorsFrom, Field, validate, type Fields } from '../forms';
import { Modal } from '../Modal';
import { toast } from '../toast';

interface RoomValues {
  name: string;
  description: string;
  visibility: RoomVisibility;
}

function readForm(form: HTMLFormElement): RoomValues {
  const fd = new FormData(form);
  return {
    name: String(fd.get('name') ?? ''),
    description: String(fd.get('description') ?? ''),
    visibility: fd.get('visibility') === 'private' ? 'private' : 'public',
  };
}

/** Name / description / visibility fields shared by the create and settings dialogs. */
function RoomFields({ fields, initial }: { fields: Fields; initial?: RoomValues }) {
  return (
    <>
      <Field
        label="Name"
        name="name"
        autoComplete="off"
        maxLength={ROOM_NAME_MAX}
        defaultValue={initial?.name}
        error={fields.name}
      />
      <Field
        label="Description"
        name="description"
        multiline
        maxLength={ROOM_DESCRIPTION_MAX}
        defaultValue={initial?.description}
        error={fields.description}
      />
      <fieldset className="radio-group">
        <legend>Visibility</legend>
        <label className="checkbox">
          <input
            type="radio"
            name="visibility"
            value="public"
            defaultChecked={(initial?.visibility ?? 'public') === 'public'}
          />
          Public — listed in the catalog, anyone can join
        </label>
        <label className="checkbox">
          <input
            type="radio"
            name="visibility"
            value="private"
            defaultChecked={initial?.visibility === 'private'}
          />
          Private — hidden, by invitation only
        </label>
      </fieldset>
    </>
  );
}

export function CreateRoomDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateRoom();
  const navigate = useNavigate();
  const [local, setLocal] = useState<Fields | null>(null);
  const server = errorsFrom(create.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = readForm(e.currentTarget);
    const errs = validate(createRoomSchema, values);
    setLocal(errs);
    if (errs) return;
    create.mutate(values, {
      onSuccess: (room) => {
        onClose();
        void navigate(`/chats/${room.id}`);
      },
    });
  }

  return (
    <Modal title="Create room" onClose={onClose}>
      <form className="modal-form" onSubmit={onSubmit} noValidate>
        <RoomFields fields={fields} />
        {!local && server.form && (
          <div className="form-error" role="alert">
            {server.form}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={create.isPending}>
            Create
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Invite a user to a private room by username (§2.4.9). */
export function InviteDialog({ chat, onClose }: { chat: ChatSummary; onClose: () => void }) {
  return (
    <Modal title={`Invite to #${chat.name}`} onClose={onClose}>
      <InviteForm
        chat={chat}
        extra={
          <button type="button" className="secondary" onClick={onClose}>
            Close
          </button>
        }
      />
    </Modal>
  );
}

/** Username field + "Send invite"; also the Manage room dialog's Invitations tab. */
export function InviteForm({ chat, extra }: { chat: ChatSummary; extra?: ReactNode }) {
  const invite = useInvite(chat.id);
  const [local, setLocal] = useState<Fields | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const server = errorsFrom(invite.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const values = { username: String(new FormData(form).get('username') ?? '') };
    const errs = validate(inviteSchema, values);
    setLocal(errs);
    setSentTo(null);
    if (errs) return;
    invite.mutate(values, {
      onSuccess: () => {
        setSentTo(values.username.trim());
        form.reset();
      },
    });
  }

  return (
    <form className="modal-form" onSubmit={onSubmit} noValidate>
      <Field label="Username" name="username" autoComplete="off" error={fields.username} />
      {!local && server.form && (
        <div className="form-error" role="alert">
          {server.form}
        </div>
      )}
      {sentTo && (
        <div className="form-success" role="status">
          Invitation sent to {sentTo}.
        </div>
      )}
      <div className="modal-actions">
        {extra}
        <button type="submit" disabled={invite.isPending}>
          Send invite
        </button>
      </div>
    </form>
  );
}

export function LeaveRoomDialog({ chat, onClose }: { chat: ChatSummary; onClose: () => void }) {
  const leave = useLeaveRoom();
  const navigate = useNavigate();
  return (
    <Modal title={`Leave #${chat.name}?`} onClose={onClose}>
      <div className="modal-form">
        <p className="modal-text">
          {chat.visibility === 'private'
            ? 'This room is private: you will need a new invitation to come back.'
            : 'You can join again from the public rooms catalog.'}
        </p>
        {leave.error && (
          <div className="form-error" role="alert">
            {errorsFrom(leave.error).form}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="danger"
            disabled={leave.isPending}
            onClick={() =>
              leave.mutate(chat.id, {
                onSuccess: () => {
                  onClose();
                  toast.success(`You left #${chat.name}.`);
                  void navigate('/');
                },
              })
            }
          >
            Leave room
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Owner-only room settings: the Manage room dialog's Settings tab. */
export function RoomSettingsForm({ chat }: { chat: ChatSummary }) {
  const update = useUpdateRoom(chat.id);
  const [local, setLocal] = useState<Fields | null>(null);
  const [saved, setSaved] = useState(false);
  const server = errorsFrom(update.error);
  const fields = local ?? server.fields;
  const initial: RoomValues = {
    name: chat.name ?? '',
    description: chat.description,
    visibility: chat.visibility ?? 'public',
  };

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = readForm(e.currentTarget);
    const errs = validate(updateRoomSchema, values);
    setLocal(errs);
    setSaved(false);
    if (!errs) update.mutate(values, { onSuccess: () => setSaved(true) });
  }

  return (
    <form className="modal-form" onSubmit={onSubmit} noValidate>
      <RoomFields fields={fields} initial={initial} />
      {!local && server.form && (
        <div className="form-error" role="alert">
          {server.form}
        </div>
      )}
      {saved && (
        <div className="form-success" role="status">
          Changes saved.
        </div>
      )}
      <div className="modal-actions">
        <button type="submit" disabled={update.isPending}>
          Save changes
        </button>
      </div>
    </form>
  );
}

/** Owner only: deletes the room with all its messages (§2.4.6), after an inline confirmation. */
export function DeleteRoomSection({ chat }: { chat: ChatSummary }) {
  const del = useDeleteRoom();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="danger-zone">
      {confirming ? (
        <>
          <p className="modal-text">
            Delete <strong>#{chat.name}</strong> for everyone? All its messages are deleted permanently.
          </p>
          {del.error && (
            <div className="form-error" role="alert">
              {errorsFrom(del.error).form}
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="secondary" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="danger"
              disabled={del.isPending}
              onClick={() =>
                del.mutate(chat.id, {
                  onSuccess: () => {
                    toast.success(`Room #${chat.name} was deleted.`);
                    void navigate('/');
                  },
                })
              }
            >
              Delete permanently
            </button>
          </div>
        </>
      ) : (
        <div className="danger-row">
          <span className="modal-text">Deleting a room removes it and all its messages.</span>
          <button type="button" className="danger" onClick={() => setConfirming(true)}>
            Delete room
          </button>
        </div>
      )}
    </div>
  );
}
