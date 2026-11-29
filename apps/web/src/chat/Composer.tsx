import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import {
  MESSAGE_TEXT_MAX_BYTES,
  attachmentSizeError,
  formatBytes,
  replyPreviewText,
  utf8Bytes,
  type ChatSummary,
  type MessageDto,
} from '@chat/shared';
import { ApiRequestError } from '../api';
import { chatLabel } from '../chats';
import { useSocket } from '../socket';
import { EmojiPicker } from './EmojiPicker';
import { Quote } from './MessageItem';
import { uploadAttachment } from './upload';

/** What the composer is doing besides writing a new message. */
export type ComposerMode = { kind: 'reply' | 'edit'; message: MessageDto } | null;

interface Props {
  chat: ChatSummary;
  mode: ComposerMode;
  onModeChange: (mode: ComposerMode) => void;
  /** A message was sent (new) or saved (edit); the ack carries the stored message. */
  onStored: (m: MessageDto, kind: 'new' | 'edit') => void;
  /** Up arrow in an empty composer: edit the user's latest message. */
  onEditLast: () => void;
}

export function Composer({ chat, mode, onModeChange, onStored, onEditLast }: Props) {
  const { socket, connected } = useSocket();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A file to send with the next message (the text becomes its comment). */
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // The unsent draft is put aside while editing and restored afterwards.
  const draft = useRef('');
  const prevMode = useRef<ComposerMode>(null);

  useEffect(() => {
    const prev = prevMode.current;
    prevMode.current = mode;
    if (mode?.kind === 'edit') {
      if (prev?.kind !== 'edit') draft.current = text;
      setText(mode.message.text);
    } else if (prev?.kind === 'edit') {
      setText(draft.current);
    }
    setError(null);
    if (mode) box.current?.focus();
    // Only mode changes drive this; `text` is read as of the switch.
  }, [mode]);

  const bytes = utf8Bytes(text);
  const tooLong = bytes > MESSAGE_TEXT_MAX_BYTES;
  // §2.3.5: a frozen DM keeps its history but takes no new messages (the server refuses them too).
  const frozen = chat.dm?.frozen ?? null;
  const editing = mode?.kind === 'edit';
  // The attached file is kept aside while editing another message.
  const pending = editing ? null : file;
  const fileError = pending ? attachmentSizeError(pending.size, pending.type) : null;
  const canSend =
    connected && !frozen && !sending && !tooLong && (pending ? !fileError : text.trim().length > 0);

  const pickFile = (f: File | null | undefined) => {
    if (!f) return;
    setFile(f);
    setError(null);
    box.current?.focus();
  };
  // §2.6.2: a file or image pasted into the message box is attached (text pastes as usual).
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.files[0];
    if (!pasted || editing || frozen) return;
    e.preventDefault();
    pickFile(pasted);
  };

  const submit = async () => {
    if (!socket || !canSend) return;
    setSending(true);
    setError(null);
    try {
      const replyToId = mode?.kind === 'reply' ? mode.message.id : undefined;
      if (pending) {
        setProgress(0);
        const stored = await uploadAttachment(
          chat.id,
          { file: pending, text, ...(replyToId ? { replyToId } : {}) },
          setProgress,
        );
        onStored(stored, 'new');
        setText('');
        setFile(null);
        if (mode) onModeChange(null);
      } else if (mode?.kind === 'edit') {
        const res = await socket
          .timeout(10_000)
          .emitWithAck('message:edit', { messageId: mode.message.id, text });
        if (!res.ok) return setError(res.error);
        onStored(res.data, 'edit');
        onModeChange(null); // restores the draft
      } else {
        const res = await socket.timeout(10_000).emitWithAck('message:send', {
          chatId: chat.id,
          text,
          ...(replyToId ? { replyToId } : {}),
        });
        if (!res.ok) return setError(res.error);
        onStored(res.data, 'new');
        setText('');
        if (mode) onModeChange(null);
      }
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'The server did not respond. Try again.');
    } finally {
      setSending(false);
      setProgress(null);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    // Enter sends; Shift+Enter inserts a newline.
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    } else if (e.key === 'Escape' && mode) {
      e.preventDefault();
      onModeChange(null);
    } else if (e.key === 'ArrowUp' && !mode && text === '' && !file) {
      e.preventDefault();
      onEditLast();
    }
  };

  /** Inserts at the caret (or replaces the selection) and keeps focus in the box. */
  const insert = (s: string) => {
    const el = box.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    setText(text.slice(0, start) + s + text.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + s.length, start + s.length);
    });
  };

  const label = chatLabel(chat);
  const note =
    error ??
    fileError ??
    (progress !== null
      ? `Uploading… ${Math.round(progress * 100)}%`
      : bytes > MESSAGE_TEXT_MAX_BYTES * 0.8
        ? `${bytes} / ${MESSAGE_TEXT_MAX_BYTES} bytes`
        : null);
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {mode && (
        <div className="composer-context" data-testid="composer-context">
          <span className="composer-context-label">
            {mode.kind === 'edit' ? 'Editing message' : 'Replying to'}
          </span>
          {mode.kind === 'reply' && (
            <Quote
              reply={{
                id: mode.message.id,
                author: mode.message.author,
                text: replyPreviewText(mode.message.text, mode.message.attachment?.name),
                deleted: false,
              }}
            />
          )}
          <button
            type="button"
            className="icon small"
            aria-label={mode.kind === 'edit' ? 'Cancel editing' : 'Cancel reply'}
            onClick={() => onModeChange(null)}
          >
            ✕
          </button>
        </div>
      )}
      {pending && (
        <div className={`composer-file${fileError ? ' error' : ''}`} data-testid="composer-file">
          <span className="composer-file-name">📎 {pending.name || 'file'}</span>
          <span className="composer-file-size">{formatBytes(pending.size)}</span>
          <button
            type="button"
            className="icon small"
            aria-label="Remove attachment"
            disabled={sending}
            onClick={() => setFile(null)}
          >
            ✕
          </button>
        </div>
      )}
      <textarea
        ref={box}
        aria-label="Message"
        disabled={!!frozen}
        placeholder={
          frozen
            ? 'Read-only'
            : !connected
              ? 'Reconnecting…'
              : pending
                ? 'Add a comment (optional)'
                : `Message ${label}`
        }
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        aria-invalid={tooLong}
      />
      <input
        ref={picker}
        type="file"
        hidden
        data-testid="file-input"
        onChange={(e) => {
          pickFile(e.target.files?.[0]);
          e.target.value = ''; // picking the same file again still fires onChange
        }}
      />
      <button
        type="button"
        className="icon composer-tool"
        aria-label="Attach file"
        title="Attach a file or image (you can also paste one)"
        disabled={!!frozen || editing || sending}
        onClick={() => picker.current?.click()}
      >
        📎
      </button>
      <EmojiPicker onPick={insert} disabled={!!frozen} />
      <button type="submit" disabled={!canSend}>
        {mode?.kind === 'edit' ? 'Save' : 'Send'}
      </button>
      {note && (
        <p className={`composer-note${error || fileError || tooLong ? ' error' : ''}`} role="status">
          {note}
        </p>
      )}
    </form>
  );
}
