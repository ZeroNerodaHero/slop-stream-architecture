import { useQuery } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { useEffect, useMemo } from 'react';

import { api, type ChatSources, type Owner } from '@/infra/api';
import { type ChatLine, chatRoomFor } from '@/infra/atoms/chat-atoms';
import { burnablePlatforms, chatLinesOf, chatPicksOf, type OverlayLine, overlayLinesOf } from '@/infra/chat-paint';
import { type ChatPick, platformsOf } from '@/infra/chat-source';
import { plainEmotes } from '@/infra/emotes';
import { queryClient } from '@/infra/query-client';
import { store } from '@/infra/store';
import type { ChatSpec } from '@/infra/text-paint';

const SOURCES_STALE_MS = 30_000;
const sourcesKey = (name: string) => ['chat-sources', name];

function allowedOf(data: ChatSources | undefined) {
  return burnablePlatforms(platformsOf(data?.sources), data?.external_chat);
}

export function useChatOverlay(name: string, owner: Owner | null, spec: ChatSpec | undefined): readonly OverlayLine[] {
  const count = chatLinesOf(spec);
  const picks = chatPicksOf(spec).join(' ');
  const room = chatRoomFor(name);
  useEffect(() => (name ? room.join(owner) : undefined), [room, name, owner?.session, owner?.token]);
  const lines = useAtomValue(room.linesAtom);
  const answer = useQuery({ queryKey: sourcesKey(name), queryFn: () => api.chatSources(name), enabled: !!name, staleTime: SOURCES_STALE_MS });
  const data = answer.data;
  return useMemo(
    () => (name ? overlayLinesOf(lines, allowedOf(data), count, plainEmotes, picks ? (picks.split(' ') as ChatPick[]) : []) : []),
    [name, lines, data, count, picks]
  );
}

interface Kept {
  lines: readonly ChatLine[];
  data: ChatSources | undefined;
  count: number;
  picks: readonly ChatPick[];
  out: readonly OverlayLine[];
}

const kept = new Map<string, Kept>();

export function stageChatLines(name: string, spec: ChatSpec | undefined): readonly OverlayLine[] {
  if (!name) return [];
  const count = chatLinesOf(spec);
  const picks = chatPicksOf(spec);
  const lines = store.get(chatRoomFor(name).linesAtom);
  const data = queryClient.getQueryData<ChatSources>(sourcesKey(name));
  const was = kept.get(name);
  if (was && was.lines === lines && was.data === data && was.count === count && was.picks.join() === picks.join()) return was.out;
  const out = overlayLinesOf(lines, allowedOf(data), count, plainEmotes, picks);
  kept.set(name, { lines, data, count, picks, out });
  return out;
}
