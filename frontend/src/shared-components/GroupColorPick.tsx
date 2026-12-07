import { GROUP_INKS, autoInk, cleanInk } from '@/infra/group-ink';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export const GROUP_SWATCHES = [
  { hex: '#5865f2', name: 'blurple' },
  { hex: '#f85149', name: 'red' },
  { hex: '#3fb950', name: 'green' },
  { hex: '#f2cc60', name: 'yellow' },
  { hex: '#bc8cff', name: 'purple' },
  { hex: '#ff9f43', name: 'orange' },
  { hex: '#39d2c0', name: 'teal' },
  { hex: '#ff6bcb', name: 'pink' }
] as const;

export function GroupColorPick({ id, value, onChange }: { id: string; value: string; onChange: (hex: string) => void }) {
  const color = value.toLowerCase();
  return (
    <>
      {GROUP_SWATCHES.map(({ hex, name }) => (
        <Tooltip key={hex} content={name}>
          <button
            type="button"
            aria-label={name}
            aria-pressed={hex === color}
            data-swatch={hex}
            onClick={() => onChange(hex)}
            style={{ backgroundColor: hex }}
            className={cn('h-6 w-6 shrink-0 rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primaryBlue', hex === color && 'outline outline-2 outline-offset-1 outline-textPrimary')}
          />
        </Tooltip>
      ))}
      <Tooltip content="more colors">
        <label className="relative h-6 w-6 shrink-0 cursor-pointer rounded-control border border-primaryStroke focus-within:border-primaryBlue" style={{ backgroundColor: color }}>
          <input
            id={id}
            type="color"
            value={color}
            onChange={(e) => onChange(e.target.value)}
            aria-label="more colors"
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </label>
      </Tooltip>
    </>
  );
}

const TEXT_SWATCH = 'h-6 w-6 shrink-0 rounded-control transition-transform duration-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primaryBlue active:scale-[0.97] motion-reduce:active:scale-100';
const TEXT_ON = 'outline outline-2 outline-offset-1 outline-textPrimary';

export function GroupTextPick({ id, value, background, onChange }: { id: string; value: string | null; background: string; onChange: (hex: string | null) => void }) {
  const ink = cleanInk(value);
  const known = ink === null || [...GROUP_INKS, ...GROUP_SWATCHES].some(({ hex }) => hex === ink);
  return (
    <>
      <Tooltip content="auto">
        <button
          type="button"
          aria-label="auto"
          aria-pressed={ink === null}
          data-text-swatch="auto"
          onClick={() => onChange(null)}
          style={{ backgroundColor: background, color: autoInk(background) }}
          className={cn(TEXT_SWATCH, 'flex items-center justify-center border border-primaryStroke text-xs font-semibold leading-none', ink === null && TEXT_ON)}
        >
          a
        </button>
      </Tooltip>
      {[...GROUP_INKS, ...GROUP_SWATCHES].map(({ hex, name }) => (
        <Tooltip key={hex} content={name}>
          <button
            type="button"
            aria-label={name}
            aria-pressed={hex === ink}
            data-text-swatch={hex}
            onClick={() => onChange(hex)}
            style={{ backgroundColor: hex }}
            className={cn(TEXT_SWATCH, (hex === '#ffffff' || hex === '#000000') && 'border border-primaryStroke', hex === ink && TEXT_ON)}
          />
        </Tooltip>
      ))}
      <Tooltip content="more colors">
        <label
          className={cn('relative h-6 w-6 shrink-0 cursor-pointer rounded-control border border-primaryStroke focus-within:border-primaryBlue', !known && TEXT_ON)}
          style={{ backgroundColor: ink ?? autoInk(background) }}
        >
          <input
            id={id}
            type="color"
            value={ink ?? (autoInk(background) === '#fff' ? '#ffffff' : '#000000')}
            onChange={(e) => onChange(e.target.value)}
            aria-label="more text colors"
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
        </label>
      </Tooltip>
    </>
  );
}
