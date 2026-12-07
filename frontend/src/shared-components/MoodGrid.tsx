import { type KeyboardEvent, useState } from 'react';

import { MOODS, type Mood, moodMove } from '@/infra/mascot';
import { Mascot, useMascotColor } from '@/shared-components/Mascot';
import { Tooltip } from '@/shared-components/Tooltip';

const CELL =
  'flex h-14 w-14 items-center justify-center rounded-panel border border-primaryStroke bg-background p-1 transition-[border-color,background-color,transform] duration-100 hover:border-primaryBlue hover:bg-backgroundTertiary focus-visible:border-primaryBlue focus-visible:bg-backgroundTertiary focus-visible:outline-none active:scale-[0.97] motion-reduce:active:scale-100';

const MOVES = ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'];

export function MoodGrid({ id, me, onPick }: { id: string; me: string; onPick: (mood: Mood) => void }) {
  const color = useMascotColor(me);
  const [lit, setLit] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [shown, setShown] = useState<number | null>(null);

  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (!MOVES.includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const next = moodMove(lit, e.key);
    setLit(next);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-mood-cell="${next}"]`)?.focus();
  }

  return (
    <div id={id} role="group" aria-label="mood" onKeyDown={keys} className="grid grid-cols-[repeat(3,3.5rem)] gap-1">
      {MOODS.map((mood, i) => (
        <Tooltip key={mood} content={mood}>
          <button
            type="button"
            data-mood-cell={i}
            data-mood={mood}
            aria-label={mood}
            tabIndex={i === lit ? 0 : -1}
            onPointerEnter={() => setHover(i)}
            onPointerLeave={() => setHover((was) => (was === i ? null : was))}
            onFocus={(e) => {
              setLit(i);
              setShown(e.currentTarget.matches(':focus-visible') ? i : null);
            }}
            onBlur={() => setShown((was) => (was === i ? null : was))}
            onClick={() => onPick(mood)}
            className={CELL}
          >
            <Mascot kind={mood} color={color} size={48} still={hover !== i && shown !== i} />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
