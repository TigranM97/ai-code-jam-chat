import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  MESSAGE_TEXT_MAX_BYTES,
  replyPreviewText,
  utf8Bytes,
  type ChatSummary,
  type MessageDto,
} from '@chat/shared';
import { chatLabel } from '../chats';
import { useSocket } from '../socket';
import { EmojiPicker } from './EmojiPicker';
import { Quote } from './MessageItem';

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
  const box = useRef<HTMLTextAreaElement>(null);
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
  const canSend = connected && !frozen && !sending && !tooLong && text.trim().length > 0;

  const submit = async () => {
    if (!socket || !canSend) return;
    setSending(true);
    setError(null);
    try {
      const s = socket.timeout(10_000);
      if (mode?.kind === 'edit') {
        const res = await s.emitWithAck('message:edit', { messageId: mode.message.id, text });
        if (!res.ok) return setError(res.error);
        onStored(res.data, 'edit');
        onModeChange(null); // restores the draft
      } else {
        const replyToId = mode?.kind === 'reply' ? mode.message.id : undefined;
        const res = await s.emitWithAck('message:send', {
          chatId: chat.id,
          text,
          ...(replyToId ? { replyToId } : {}),
        });
        if (!res.ok) return setError(res.error);
        onStored(res.data, 'new');
        setText('');
        if (mode) onModeChange(null);
      }
    } catch {
      setError('The server did not respond. Try again.');
    } finally {
      setSending(false);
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
    } else if (e.key === 'ArrowUp' && !mode && text === '') {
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
                text: replyPreviewText(mode.message.text),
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
      <textarea
        ref={box}
        aria-label="Message"
        disabled={!!frozen}
        placeholder={frozen ? 'Read-only' : connected ? `Message ${label}` : 'Reconnecting…'}
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        aria-invalid={tooLong}
      />
      <EmojiPicker onPick={insert} disabled={!!frozen} />
      <button type="submit" disabled={!canSend}>
        {mode?.kind === 'edit' ? 'Save' : 'Send'}
      </button>
      {(error || bytes > MESSAGE_TEXT_MAX_BYTES * 0.8) && (
        <p className={`composer-note${error || tooLong ? ' error' : ''}`} role="status">
          {error ?? `${bytes} / ${MESSAGE_TEXT_MAX_BYTES} bytes`}
        </p>
      )}
    </form>
  );
}
