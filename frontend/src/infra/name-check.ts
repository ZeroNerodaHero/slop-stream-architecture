export type NameState = 'free' | 'taken' | null;

export const NAME_CHECK_MS = 300;

const NAME_RE = /^[a-z0-9_-]{1,32}$/;

export function typedName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
}

export interface NameAnswer {
  name: string;
  free: boolean;
}

export function nameStateOf(wanted: string, answer: NameAnswer | null, takenOnClaim: string | null): NameState {
  if (!NAME_RE.test(wanted)) return null;
  if (takenOnClaim === wanted) return 'taken';
  if (!answer || answer.name !== wanted) return null;
  return answer.free ? 'free' : 'taken';
}

export function mayClaim(wanted: string, state: NameState): boolean {
  return NAME_RE.test(wanted) && state !== 'taken';
}

export function checkNames(ask: (name: string) => Promise<boolean>, onAnswer: (answer: NameAnswer) => void, wait = NAME_CHECK_MS) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latest = '';
  return {
    typed(name: string) {
      latest = name;
      if (timer) clearTimeout(timer);
      timer = null;
      if (!NAME_RE.test(name)) return;
      timer = setTimeout(() => {
        timer = null;
        ask(name)
          .then((free) => {
            if (latest === name) onAnswer({ name, free });
          })
          .catch(() => {});
      }, wait);
    },
    stop() {
      latest = '';
      if (timer) clearTimeout(timer);
      timer = null;
    }
  };
}
