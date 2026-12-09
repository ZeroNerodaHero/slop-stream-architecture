export type LocalSearch = {
  words: string[];
  phrases: string[][];
  from: string | null;
  image: boolean;
  link: boolean;
  video: boolean;
  before: number | null;
  after: number | null;
};

export type LocalEntry = { id: number; from: string; at: number; text: string; images: number; video: boolean };

export const LOCAL_LIMIT = 50;
const SEARCH_CHARS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

const LINK = /(^|[^\p{L}\p{N}])(https?:\/\/|www\.)\S/iu;
const VIDEO_LINK =
  /(^|[^\p{L}\p{N}])(https?:\/\/|www\.)\S*(youtube\.com\/(watch|shorts|live|embed)|youtu\.be\/|youtube-nocookie\.com\/embed\/|twitch\.tv\/[\p{L}\p{N}_]|vimeo\.com\/(\S*\/)?[0-9]|streamable\.com\/|dailymotion\.com\/(video|embed)\/|dai\.ly\/|kick\.com\/\S*\/clips?\/|tiktok\.com\/|\.(mp4|webm|mov|m3u8)([?#]|\p{P}*(\s|$)))/iu;
const VALID_NAME = /^[a-z0-9_-]{1,32}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export const lexemes = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

function dayOf(value: string): number | null {
  const m = DAY.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1970) return null;
  const at = Date.UTC(y, mo - 1, d);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return at;
}

export function parseLocalSearch(raw: string): { search: LocalSearch } | { error: string } {
  const q = raw.trim();
  if ([...q].length > SEARCH_CHARS) return { error: 'too long' };
  const search: LocalSearch = { words: [], phrases: [], from: null, image: false, link: false, video: false, before: null, after: null };
  let phrase: string[] | null = null;
  let quoted = false;
  for (const token of q.split(/\s+/).filter(Boolean)) {
    if (quoted || token.startsWith('"')) {
      (phrase ??= []).push(token.replace(/"/g, ''));
      if ((token.match(/"/g) ?? []).length % 2 === 1) quoted = !quoted;
      if (!quoted) {
        search.phrases.push(lexemes(phrase.join(' ')));
        phrase = null;
      }
      continue;
    }
    const colon = token.indexOf(':');
    if (colon < 0) {
      search.words.push(token);
      continue;
    }
    const key = token.slice(0, colon).toLowerCase();
    const value = token.slice(colon + 1);
    const bad = (want: string) => ({ error: `${key}: wants ${want}` });
    if (key === 'from') {
      const name = value.toLowerCase();
      if (!VALID_NAME.test(name)) return bad('a name, like from:bob');
      search.from = name;
    } else if (key === 'channel' || key === 'in') {
      return { error: "channel: is for a group's chat" };
    } else if (key === 'has') {
      const kind = value.toLowerCase();
      if (kind === 'image' || kind === 'picture') search.image = true;
      else if (kind === 'link' || kind === 'url') search.link = true;
      else if (kind === 'video' || kind === 'clip') search.video = true;
      else return bad('image, link or video');
    } else if (key === 'before' || key === 'after') {
      const day = dayOf(value);
      if (day === null) return bad(`a day, like ${key}:2026-10-30`);
      if (key === 'before') search.before = day;
      else search.after = day + DAY_MS;
    } else {
      search.words.push(token);
    }
  }
  if (phrase) search.phrases.push(lexemes(phrase.join(' ')));
  search.phrases = search.phrases.filter((p) => p.length > 0);
  const filtered = search.from !== null || search.image || search.link || search.video || search.before !== null || search.after !== null;
  if (search.words.length === 0 && search.phrases.length === 0 && !filtered) return { error: 'say what to look for' };
  return { search };
}

function hasRun(text: string[], run: string[]): boolean {
  for (let i = 0; i + run.length <= text.length; i++) {
    if (run.every((w, j) => text[i + j] === w)) return true;
  }
  return false;
}

export function matchesLocal(entry: LocalEntry, s: LocalSearch): boolean {
  if (s.from !== null && entry.from !== s.from) return false;
  if (s.image && entry.images === 0) return false;
  if (s.link && !LINK.test(entry.text)) return false;
  if (s.video && !(entry.video || (LINK.test(entry.text) && VIDEO_LINK.test(entry.text)))) return false;
  if (s.before !== null && !(entry.at < s.before)) return false;
  if (s.after !== null && !(entry.at >= s.after)) return false;
  const said = lexemes(entry.text);
  const have = new Set(said);
  for (const word of s.words) {
    for (const w of lexemes(word)) if (!have.has(w)) return false;
  }
  for (const phrase of s.phrases) if (!hasRun(said, phrase)) return false;
  return true;
}

export function searchLocal<T extends LocalEntry>(entries: readonly T[], s: LocalSearch, limit = LOCAL_LIMIT): T[] {
  return entries
    .filter((e) => matchesLocal(e, s))
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}
