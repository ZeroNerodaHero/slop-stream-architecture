import { type MediaGone } from '@/infra/chat-video';
import { cn } from '@/utils/cn';

const GONE_WORDS: Record<MediaGone, string> = {
  removed: 'removed',
  'members only': 'members only',
  hidden: 'hidden: adult content is off in this group'
};

export function MediaGoneNote({ why, className }: { why: MediaGone; className?: string }) {
  return (
    <span data-media-gone={why} className={cn('mt-1 inline-flex items-center bg-backgroundTertiary px-2 py-1 text-xs italic text-textSecondary', className)}>
      {GONE_WORDS[why]}
    </span>
  );
}
