import type { ChatStyle } from '@/infra/atoms/settings-atoms';

export const FACE_SIZE: Record<ChatStyle, string> = {
  log: 'h-4 w-4 text-[9px]',
  bubbles: 'h-6 w-6 text-[11px]',
  blocks: 'h-8 w-8 text-sm'
};

export function faceShown(shape: ChatStyle, faced: boolean, first: boolean, mine: boolean): boolean {
  if (shape === 'blocks') return first;
  if (shape === 'bubbles') return faced && first && !mine;
  return faced;
}
