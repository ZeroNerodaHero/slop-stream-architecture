import { useSyncExternalStore } from 'react';
import { cn } from '@/utils/cn';

export const MOBILE_QUERY = '(max-width: 767.98px)';

function subscribe(changed: () => void): () => void {
  const list = window.matchMedia(MOBILE_QUERY);
  list.addEventListener('change', changed);
  return () => list.removeEventListener('change', changed);
}

export function useIsMobile(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(MOBILE_QUERY).matches,
    () => false
  );
}

export const TOUCH_CHAT_QUERY = `${MOBILE_QUERY}, (hover: none) and (pointer: coarse)`;

function subscribeTouchChat(changed: () => void): () => void {
  const list = window.matchMedia(TOUCH_CHAT_QUERY);
  list.addEventListener('change', changed);
  return () => list.removeEventListener('change', changed);
}

export function useTouchChat(): boolean {
  return useSyncExternalStore(
    subscribeTouchChat,
    () => window.matchMedia(TOUCH_CHAT_QUERY).matches,
    () => false
  );
}

const STRIP_EASE = 'duration-200 ease-out motion-reduce:transition-none';

const PAGE_WIDTH = '(100vw - env(safe-area-inset-left) - env(safe-area-inset-right))';

const STRIP_SCALE = 0.4;

export function keyboardStrip(strip: boolean) {
  return {
    style: { height: `calc(${PAGE_WIDTH} * 9 / 16 * ${strip ? STRIP_SCALE : 1})` },
    box: `overflow-hidden bg-black transition-[height] ${STRIP_EASE}`,
    frame: cn(`origin-top transition-transform ${STRIP_EASE}`, strip && 'scale-[0.4]'),
    overlay: cn('transition-[opacity,transform,visibility] delay-0 duration-200 motion-reduce:transition-none', strip && 'pointer-events-none invisible opacity-0'),
    fold: cn(`grid shrink-0 transition-[grid-template-rows,visibility] ${STRIP_EASE}`, strip ? 'invisible grid-rows-[0fr]' : 'grid-rows-[1fr]')
  };
}

export const COMPOSER_BOTTOM = 'pb-[max(0.5rem,calc(env(safe-area-inset-bottom)-var(--kbh,0px)))]';

const VIEWPORT = 'fixed inset-x-0 translate-y-[var(--vvt,0px)] overflow-hidden';

export const PHONE_LAYER = `${VIEWPORT} top-0 h-[var(--vvh,100dvh)]`;

export const PHONE_SHELL = `group/phone ${VIEWPORT} [--sticky-top:0px] top-[var(--banner-h,0px)] flex h-[calc(var(--vvh,100dvh)-var(--banner-h,0px))] flex-col bg-background pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]`;

export const CHAT_MOBILE =
  'min-h-0 rounded-none border-0 bg-background [--chat-fade:var(--background)] [&>header]:px-3 [&_#chat-lines]:px-3 [&>footer]:px-3 [&>footer]:pt-2 [&>footer]:pb-[max(0.5rem,calc(env(safe-area-inset-bottom)-var(--kbh,0px)))]';
