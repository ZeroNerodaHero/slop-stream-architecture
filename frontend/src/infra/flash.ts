export type FlashPhase = 'hidden' | 'shown' | 'fading';

export const FLASH_HOLD_MS = 2500;
export const FLASH_FADE_MS = 300;

export interface Flash {
  show: () => void;
  stop: () => void;
}

export function createFlash(onPhase: (phase: FlashPhase) => void, still: () => boolean): Flash {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const hide = () => {
    timer = null;
    onPhase('hidden');
  };
  return {
    show() {
      stop();
      onPhase('shown');
      timer = setTimeout(() => {
        if (still()) return hide();
        onPhase('fading');
        timer = setTimeout(hide, FLASH_FADE_MS);
      }, FLASH_HOLD_MS);
    },
    stop
  };
}
