import { useEffect, useRef, useState } from 'react';

/** Splits a run of single-code-point emoji (variation selectors dropped). */
const list = (s: string) => [...s].filter((c) => c.codePointAt(0) !== 0xfe0f);

// A small built-in set; any other emoji can still be typed or pasted (text is UTF-8).
const EMOJI_GROUPS: { name: string; emoji: string[] }[] = [
  {
    name: 'Smileys',
    emoji: list(
      '😀😃😄😁😆😅😂🤣😊😇🙂😉😍🥰😘😋😛😜🤪🤔🤨😐😑😶🙄😏😬😌😴🤤😷🤒🤯🥳😎🤓😕😟😮😲😳🥺😢😭😱😤😡🤬',
    ),
  },
  { name: 'Gestures', emoji: list('👍👎👌✌🤞🤟🤘🤙👈👉👆👇👋🤚✋🖖👏🙌👐🤲🙏💪') },
  { name: 'Hearts & symbols', emoji: list('❤🧡💛💚💙💜🖤🤍💔💯✨🔥⭐🎉🎊✅❌❓❗💡💬👀🚀') },
  { name: 'Things', emoji: list('☕🍕🍔🍟🍰🍺🍻🎂🎁🏆⚽🎮🎧🎵📌📎📅💻📱🐛🐱🐶🌞🌧') },
];

/** Emoji button + popover grid; `onPick` gets the chosen emoji. Esc or a click outside closes it. */
export function EmojiPicker({ onPick, disabled }: { onPick: (emoji: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="emoji-picker" ref={ref}>
      <button
        type="button"
        className="icon"
        aria-label="Insert emoji"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        😊
      </button>
      {open && (
        <div className="emoji-popover" role="dialog" aria-label="Emoji">
          {EMOJI_GROUPS.map((g) => (
            <section key={g.name}>
              <h3>{g.name}</h3>
              <div className="emoji-grid">
                {g.emoji.map((e) => (
                  <button
                    key={e}
                    type="button"
                    aria-label={e}
                    onClick={() => {
                      onPick(e);
                      setOpen(false);
                    }}
                  >
                    {e}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
