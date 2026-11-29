import { memo, useState } from 'react';
import type { MessageDto, ReplyPreview } from '@chat/shared';
import { Modal } from '../Modal';
import { useSocket } from '../socket';

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const messageDomId = (id: number) => `msg-${id}`;

/** The quoted message above a reply; clicking it jumps to the original when it is loaded. */
export function Quote({ reply, onClick }: { reply: ReplyPreview; onClick?: () => void }) {
  const body = reply.deleted ? <em>Message deleted</em> : reply.text;
  return (
    <button
      type="button"
      className={`message-quote${reply.deleted ? ' deleted' : ''}`}
      onClick={onClick}
      disabled={reply.deleted || !onClick}
      data-testid="message-quote"
    >
      <span className="message-quote-author">{reply.author?.username ?? 'Deleted user'}</span>
      <span className="message-quote-text">{body}</span>
    </button>
  );
}

interface Props {
  message: MessageDto;
  mine: boolean;
  /** Author, or a room admin/owner. */
  canDelete: boolean;
  /** Writing is possible (connected, not a read-only DM). */
  canAct: boolean;
  highlighted: boolean;
  onReply: (m: MessageDto) => void;
  onEdit: (m: MessageDto) => void;
  onDelete: (m: MessageDto) => void;
  onQuoteClick: (id: number) => void;
}

export const MessageItem = memo(function MessageItem({
  message: m,
  mine,
  canDelete,
  canAct,
  highlighted,
  onReply,
  onEdit,
  onDelete,
  onQuoteClick,
}: Props) {
  const created = new Date(m.createdAt);
  return (
    <article
      id={messageDomId(m.id)}
      className={`message${mine ? ' own' : ''}${highlighted ? ' highlighted' : ''}`}
      data-testid="message"
    >
      <div className="message-meta">
        <span className="message-author">{m.author?.username ?? 'Deleted user'}</span>
        <time dateTime={m.createdAt} title={fullFormat.format(created)}>
          {timeFormat.format(created)}
        </time>
        {m.editedAt && (
          <span className="message-edited" title={`Edited ${fullFormat.format(new Date(m.editedAt))}`}>
            edited
          </span>
        )}
      </div>
      {m.replyTo && <Quote reply={m.replyTo} onClick={() => onQuoteClick(m.replyTo!.id)} />}
      <div className="message-text">{m.text}</div>
      {canAct && (
        <div className="message-actions" role="toolbar" aria-label="Actions">
          <button type="button" onClick={() => onReply(m)}>
            Reply
          </button>
          {mine && (
            <button type="button" onClick={() => onEdit(m)}>
              Edit
            </button>
          )}
          {canDelete && (
            <button type="button" className="danger-text" onClick={() => onDelete(m)}>
              Delete
            </button>
          )}
        </div>
      )}
    </article>
  );
});

/** Confirms and deletes a message; the list updates from the `message:deleted` broadcast. */
export function DeleteMessageDialog({ message, onClose }: { message: MessageDto; onClose: () => void }) {
  const { socket } = useSocket();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async () => {
    if (!socket) return;
    setPending(true);
    setError(null);
    try {
      const res = await socket.timeout(10_000).emitWithAck('message:delete', { messageId: message.id });
      if (res.ok) return onClose();
      setError(res.error);
    } catch {
      setError('The server did not respond. Try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal title="Delete message?" onClose={onClose}>
      <div className="modal-form">
        <blockquote className="modal-quote">
          <strong>{message.author?.username ?? 'Deleted user'}</strong>
          <span>{message.text}</span>
        </blockquote>
        <p className="modal-text">It will be removed for everyone. This can’t be undone.</p>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="danger" disabled={pending} onClick={() => void remove()}>
            Delete
          </button>
        </div>
      </div>
    </Modal>
  );
}
