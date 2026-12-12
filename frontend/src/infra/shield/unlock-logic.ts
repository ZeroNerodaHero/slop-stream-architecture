export type UnlockOption = 'passkey' | 'scan' | 'words';

export type DeviceProbe = { coarse: boolean; screenW: number; screenH: number; uaMobile?: boolean | null };

export const PHONE_MAX = 768;

export const isPhone = (p: DeviceProbe): boolean => p.uaMobile === true || (p.coarse && Math.min(p.screenW, p.screenH) < PHONE_MAX);

export const probeDevice = (): DeviceProbe => {
  if (typeof window === 'undefined') return { coarse: false, screenW: 1440, screenH: 900 };
  const ua = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  return {
    coarse: typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches,
    screenW: window.screen?.width ?? window.innerWidth,
    screenH: window.screen?.height ?? window.innerHeight,
    uaMobile: ua?.mobile ?? null
  };
};

export type SheetInput = { phone: boolean; passkeysOn: boolean; passkeyShown: boolean; linkOn: boolean };

export const sheetOptions = (s: SheetInput): UnlockOption[] => {
  const out: UnlockOption[] = [];
  if (s.passkeysOn && s.passkeyShown) out.push('passkey');
  if (s.phone && s.linkOn) out.push('scan');
  out.push('words');
  return out;
};

export type AutoOpenInput = { state: string; id: string | null; opened: string | null; unlockOn: boolean; path: string | undefined; passkeyLogin: boolean };

export const autoOpenSheet = (o: AutoOpenInput): o is AutoOpenInput & { id: string } =>
  o.state === 'locked' && !!o.id && o.opened !== o.id && o.unlockOn && o.path !== '/link' && !o.passkeyLogin;

export type AskInput = { passkeyLogin: boolean; unlockOn: boolean; state: string; chat: string | null; asked: string | null };

export const askOnOpen = (o: AskInput): o is AskInput & { chat: string } => o.passkeyLogin && o.unlockOn && o.state === 'locked' && !!o.chat && o.chat !== o.asked;

export type LogoutWarning = 'none' | 'toast' | 'note' | 'last';

export const logoutWarningFrom = (o: { ready: boolean; passkeysOn: boolean; passkeys: number; logins: number }): LogoutWarning => {
  if (!o.ready) return 'none';
  if (!o.passkeysOn) return o.logins <= 1 ? 'last' : 'none';
  if (o.passkeys > 0) return 'toast';
  return o.logins <= 1 ? 'last' : 'note';
};

export const kitText = (name: string, words: string[], date: Date): string =>
  [
    'nodentity recovery kit',
    `account: ${name}`,
    `made: ${date.toISOString().slice(0, 10)}`,
    '',
    ...words.map((w, i) => `${String(i + 1).padStart(2, ' ')}. ${w}`),
    '',
    'Anyone with these words can read your private messages',
    ''
  ].join('\n');

export const kitFileName = (name: string): string => `nodentity-recovery-kit-${name.replace(/[^a-z0-9_-]/gi, '')}.txt`;
