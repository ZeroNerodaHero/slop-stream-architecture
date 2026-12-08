export const TAB_TITLE_CAP = 60;
export const DEFAULT_TAB_TITLE = '#{channel} / {group}';

export function groupTabTitle(template: string | null | undefined, group: string, channel: string, voice: boolean): string {
  const picked = template?.trim() ? template.trim() : DEFAULT_TAB_TITLE;
  const named = voice ? picked.replaceAll('#{channel}', '{channel}') : picked;
  return named.replaceAll('{channel}', channel).replaceAll('{group}', group).trim() || group;
}

interface Held {
  title: string | null;
}

export interface TitleTarget {
  title: string;
}

export class TitleStack {
  private held: Held[] = [];
  private before: string | null = null;
  private shown: string | null = null;
  private readonly target: TitleTarget;

  constructor(target: TitleTarget) {
    this.target = target;
  }

  hold(): Held {
    const entry: Held = { title: null };
    this.held.push(entry);
    return entry;
  }

  set(entry: Held, title: string | null): void {
    if (entry.title === title) return;
    entry.title = title;
    this.show();
  }

  drop(entry: Held): void {
    const at = this.held.indexOf(entry);
    if (at < 0) return;
    this.held.splice(at, 1);
    this.show();
  }

  private show(): void {
    const top = this.held.findLast((e) => e.title !== null)?.title ?? null;
    if (top !== null) {
      if (this.shown === null) this.before = this.target.title;
      if (this.target.title !== top) this.target.title = top;
      this.shown = top;
      return;
    }
    if (this.shown !== null && this.target.title === this.shown && this.before !== null) this.target.title = this.before;
    this.shown = null;
    this.before = null;
  }
}
