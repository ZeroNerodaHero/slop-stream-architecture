import { useQuery } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { useState } from 'react';

import { api } from '@/infra/api';
import { setChat, streamNameAtom } from '@/infra/atoms/publish-atoms';
import {
  blockedWhy,
  CHAT_FRAME_HEIGHT,
  CHAT_PICK_WORDS,
  CHAT_SIZE_MAX,
  CHAT_SIZE_MIN,
  CHAT_STYLE,
  chatFacesOf,
  chatLinesOf,
  chatNote,
  chatPicksOf,
  chatPixels
} from '@/infra/chat-paint';
import type { ChatPick } from '@/infra/chat-source';
import type { Source } from '@/infra/scene';
import { type Shape, SHAPES } from '@/infra/shape';
import { CHAT_LINES_MAX, CHAT_PICKS, TEXT_ALIGNS, TEXT_BG, TEXT_COLOR, type TextAlign } from '@/infra/text-paint';
import { Slider } from '@/shared-components/Slider';
import { ColorChip, ColorPick } from '@/shared-components/about/ColorPick';
import { PlatformLogo, SLOP_LOGO } from '@/shared-components/ChatSource';
import { Segmented } from '@/shared-components/Segmented';
import { Switch } from '@/shared-components/Switch';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const ALIGN_OPTIONS = TEXT_ALIGNS.map((value) => ({ value, label: value }));
const SHAPE_OPTIONS = SHAPES.map((value) => ({ value, label: value }));
const ROW = 'flex min-h-7 items-center gap-2';
const WORD = 'flex-1 text-xs text-textSecondary';
const SOURCES_STALE_MS = 30_000;

const CHIP = 'flex items-center gap-1 rounded-control border px-1.5 py-0.5 text-xs transition-colors';
const CHIP_ON = 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue';
const CHIP_OFF = 'border-primaryStroke text-textSecondary hover:border-secondaryStroke hover:text-textPrimary';
const CHIP_LOCKED = 'cursor-default border-dashed border-primaryStroke text-textTertiary opacity-60';

function PickIcon({ pick }: { pick: ChatPick }) {
  if (pick === 'slop') return <img src={SLOP_LOGO} alt="" draggable={false} className="size-3 rounded-avatar object-cover" />;
  return <PlatformLogo platform={pick} size={12} />;
}

type Picking = 'color' | 'bg' | null;

export function ChatOverlaySettings({ source }: { source: Source }) {
  const name = useAtomValue(streamNameAtom);
  const answer = useQuery({ queryKey: ['chat-sources', name], queryFn: () => api.chatSources(name), enabled: !!name, staleTime: SOURCES_STALE_MS });
  const data = answer.data;
  const picks = chatPicksOf(source.chat);
  const flip = (pick: ChatPick) => setChat(source.id, { platforms: CHAT_PICKS.filter((p) => (p === pick ? !picks.includes(p) : picks.includes(p))) });
  const style = source.style ?? CHAT_STYLE;
  const lines = chatLinesOf(source.chat);
  const [picking, setPicking] = useState<Picking>(null);
  const pixels = chatPixels(style.size);
  const faces = chatFacesOf(source.chat);
  const shape: Shape = style.shape && style.shape !== 'default' ? style.shape : 'bubble';
  const toggle = (what: Exclude<Picking, null>) => setPicking(picking === what ? null : what);
  return (
    <div id="source-chat" className="flex min-w-0 flex-col gap-2 border-t border-primaryStroke px-3 py-2.5">
      <div className={ROW}>
        <span className={WORD}>show</span>
        <span id="chat-platforms" role="group" aria-label="platforms on the stream" className="flex items-center gap-1.5">
          {CHAT_PICKS.map((pick) => {
            const on = picks.includes(pick);
            const why = blockedWhy(pick, data);
            const word = CHAT_PICK_WORDS[pick];
            return (
              <Tooltip key={pick} content={why ?? `${on ? 'hide' : 'show'} ${word} lines`}>
                <button
                  id={`chat-platform-${pick}`}
                  type="button"
                  aria-pressed={on}
                  aria-disabled={why ? true : undefined}
                  aria-label={why ? `${word}: ${why}` : `${word} lines`}
                  data-on={on || undefined}
                  data-blocked={why ? true : undefined}
                  onClick={() => !why && flip(pick)}
                  className={cn(CHIP, why ? CHIP_LOCKED : on ? CHIP_ON : CHIP_OFF)}
                >
                  <PickIcon pick={pick} />
                  {word}
                </button>
              </Tooltip>
            );
          })}
        </span>
      </div>
      <Slider
        id="chat-lines"
        label="lines"
        ariaLabel="chat lines"
        min={1}
        max={CHAT_LINES_MAX}
        step={1}
        value={lines}
        format={String}
        valueText={`${lines} lines`}
        valueId="chat-lines-value"
        onChange={(next) => setChat(source.id, { lines: next })}
      />
      <Slider
        id="chat-size"
        label="size"
        ariaLabel="chat text size"
        min={CHAT_SIZE_MIN}
        max={CHAT_SIZE_MAX}
        step={1 / CHAT_FRAME_HEIGHT}
        value={style.size}
        format={(v) => `${chatPixels(v)}px`}
        valueText={`${pixels} pixels on a ${CHAT_FRAME_HEIGHT}p stream`}
        valueId="chat-size-value"
        onChange={(size) => setChat(source.id, { style: { size: chatPixels(size) / CHAT_FRAME_HEIGHT } })}
      />
      <div className={ROW}>
        <span className={WORD}>site pictures</span>
        <Switch id="chat-faces" label="site pictures" checked={faces} onChange={(next) => setChat(source.id, { faces: next })} />
      </div>
      <Segmented<TextAlign>
        id="chat-align"
        label="chat alignment"
        options={ALIGN_OPTIONS}
        value={style.align ?? 'left'}
        onChange={(align) => setChat(source.id, { style: { align } })}
        className="w-full"
      />
      <div className={ROW}>
        <span className={WORD}>colors</span>
        <ColorChip id="chat-color-chip" word="text" value={style.color} open={picking === 'color'} onClick={() => toggle('color')} />
        <ColorChip id="chat-bg-chip" word="background" value={style.bg ?? ''} open={picking === 'bg'} onClick={() => toggle('bg')} />
      </div>
      {picking === 'color' && (
        <ColorPick
          id="chat-color"
          label="chat text color"
          value={style.color}
          fallback={TEXT_COLOR}
          reset={{ word: 'white', tip: 'white text' }}
          onChange={(color) => setChat(source.id, { style: { color: color || TEXT_COLOR } })}
        />
      )}
      {picking === 'bg' && (
        <ColorPick
          id="chat-bg"
          label="chat background"
          value={style.bg ?? ''}
          fallback={TEXT_BG}
          reset={{ word: 'none', tip: 'no background' }}
          onChange={(bg) => setChat(source.id, { style: { bg: bg || undefined } })}
        />
      )}
      {style.bg && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <span id="chat-shape-word" className="text-xs text-textSecondary">
            shape
          </span>
          <Segmented<Shape>
            id="chat-shape"
            label="chat line shape"
            options={SHAPE_OPTIONS}
            value={shape}
            onChange={(next) => setChat(source.id, { style: { shape: next } })}
            className="w-full"
          />
        </div>
      )}
      {(data || picks.length === 0) && (
        <p id="chat-privacy" className="text-xs text-textTertiary">
          {chatNote(picks, data)}
        </p>
      )}
    </div>
  );
}
