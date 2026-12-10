import type { Sas } from '@/infra/shield/link';

export function LinkSas({ id, sas }: { id: string; sas: Sas }) {
  return (
    <div id={id} className="flex flex-col items-center gap-1 rounded-card border border-primaryStroke bg-background px-4 py-3">
      <p role="img" aria-label={`code: ${sas.emoji.join(' ')}`} className="flex gap-3 text-4xl leading-none">
        {sas.emoji.map((e, i) => (
          <span key={i}>{e}</span>
        ))}
      </p>
      <p className="font-mono text-lg font-semibold tracking-widest text-textPrimary">{sas.digits}</p>
    </div>
  );
}
