import { memo, useState, type MouseEvent } from 'react';
import {
  attachmentUrl,
  formatBytes,
  replyPreviewText,
  type AttachmentDto,
  type MessageDto,
  type ReplyPreview,
} from '@chat/shared';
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

/**
 * An image preview (click opens the full image) or a file card with a download link. The preview
 * box has a fixed height, so images loading later never shift the message list.
 */
function Attachment({ file }: { file: AttachmentDto }) {
  // Access can end while the message is still on screen (banned, left, message deleted): the
  // server then answers 404, and we say so instead of showing a broken image or saving an error.
  const [unavailable, setUnavailable] = useState(false);
  const meta = `${file.name} · ${formatBytes(file.size)}`;
  if (file.isImage && unavailable) {
    return (
      <div className="attachment-image unavailable" title={meta} data-testid="attachment-unavailable">
        <span>🚫 Image unavailable</span>
        <span className="attachment-name">{file.name}</span>
      </div>
    );
  }
  if (file.isImage) {
    return (
      <a
        className="attachment-image"
        href={attachmentUrl(file.id)}
        target="_blank"
        rel="noreferrer"
        title={meta}
        data-testid="attachment-image"
      >
        <img
          src={attachmentUrl(file.id)}
          alt={file.name}
          loading="lazy"
          onError={() => setUnavailable(true)}
        />
      </a>
    );
  }

  const download = async (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.currentTarget.dataset.checked) {
      delete e.currentTarget.dataset.checked;
      return; // the re-dispatched click: let the browser download
    }
    e.preventDefault();
    const link = e.currentTarget;
    const ok = await fetch(link.href, { method: 'HEAD', credentials: 'same-origin' }).then(
      (r) => r.ok,
      () => false,
    );
    if (!ok) return setUnavailable(true);
    link.dataset.checked = '1';
    link.click();
  };

  return (
    <div className="attachment-file" data-testid="attachment-file">
      <span className="attachment-icon" aria-hidden="true">
        📄
      </span>
      <span className="attachment-name">{file.name}</span>
      <span className="attachment-size">{formatBytes(file.size)}</span>
      {unavailable ? (
        <span className="attachment-unavailable" role="status">
          File unavailable
        </span>
      ) : (
        <a
          href={attachmentUrl(file.id, true)}
          download={file.name}
          className="attachment-download"
          onClick={(e) => void download(e)}
        >
          Download
        </a>
      )}
    </div>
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
      {m.attachment && <Attachment file={m.attachment} />}
      {m.text && <div className="message-text">{m.text}</div>}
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
          <span>{replyPreviewText(message.text, message.attachment?.name)}</span>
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
