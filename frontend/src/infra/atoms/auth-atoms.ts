import { atom } from 'jotai';

import { api, ApiError, type MeInfo, messageOf, type OAuthProvider } from '@/infra/api';
import { wipe as wipeShield } from '@/infra/shield/db';
import { store } from '@/infra/store';

export const meAtom = atom<string | null | undefined>(undefined);
export const myIdAtom = atom<string | null>(null);
export const renamedAtAtom = atom<string | null>(null);
export const hasPasswordAtom = atom(true);
export const heldNamesAtom = atom<string[]>([]);
export const oauthVerifiedAtom = atom(false);

function setMeInfo(r: MeInfo) {
  store.set(myIdAtom, r.id ?? null);
  store.set(renamedAtAtom, r.renamed_at ?? null);
  store.set(hasPasswordAtom, r.has_password !== false);
  store.set(heldNamesAtom, r.held ?? []);
  store.set(oauthVerifiedAtom, r.oauth_verified === true);
}
export const authBusyAtom = atom(false);
export const authErrorAtom = atom('');

let asked: Promise<void> | null = null;

declare global {
  interface Window {
    __bootMe?: Promise<Response>;
  }
}

function askMe(): Promise<MeInfo> {
  const boot = window.__bootMe;
  delete window.__bootMe;
  return boot ? api.meAsked(boot) : api.me();
}

export function loadMe(): Promise<void> {
  if (!asked) {
    asked = askMe()
      .then((r) => {
        setMeInfo(r);
        store.set(meAtom, r.name);
      })
      .catch(() => {
        store.set(meAtom, null);
        asked = null;
      });
  }
  return asked;
}

export function forgetMe() {
  void wipeShield();
  store.set(meAtom, null);
  store.set(myIdAtom, null);
  store.set(renamedAtAtom, null);
  store.set(heldNamesAtom, []);
  store.set(oauthVerifiedAtom, false);
  asked = null;
}

export function reloadMe(): Promise<void> {
  asked = null;
  return loadMe();
}

async function fillMeInfo(): Promise<void> {
  try {
    setMeInfo(await api.me());
  } catch {
  }
}

async function attempt(call: () => Promise<{ name: string }>): Promise<boolean> {
  store.set(authBusyAtom, true);
  store.set(authErrorAtom, '');
  try {
    const r = await call();
    store.set(meAtom, r.name);
    void fillMeInfo();
    return true;
  } catch (err) {
    store.set(authErrorAtom, messageOf(err));
    return false;
  } finally {
    store.set(authBusyAtom, false);
  }
}

export function login(name: string, password: string, turnstileToken?: string): Promise<boolean> {
  return attempt(() => api.login(name.trim().toLowerCase(), password, turnstileToken));
}

export const passkeySignInAtom = atom(false);

let passkeySignInAsked: Promise<void> | null = null;

const passkeysWork = () =>
  typeof window !== 'undefined' && window.isSecureContext && typeof window.PublicKeyCredential !== 'undefined' && !!navigator.credentials && !('__TAURI_INTERNALS__' in window);

export function loadPasskeySignIn(): Promise<void> {
  if (!passkeysWork()) return Promise.resolve();
  passkeySignInAsked ??= api
    .shieldConfig()
    .then((c) => store.set(passkeySignInAtom, c.enabled.passkey_login === true))
    .catch(() => {
      passkeySignInAsked = null;
    });
  return passkeySignInAsked;
}

export type PasskeySignIn ={ result: 'ok' | 'cancelled' } | { result: 'failed'; word: string };

const loadPasskeyLogin = () => Promise.all([import('@/infra/shield/passkey-login'), import('@/infra/shield/passkey')]);

export const preloadPasskeyLogin = () => {
  void loadPasskeyLogin().catch(() => undefined);
};

const unlockLater = async (credHash: Uint8Array, prfOut: Uint8Array) => {
  try {
    const { unlockAfterLogin } = await import('@/infra/atoms/shield-atoms');
    await unlockAfterLogin(credHash, prfOut);
  } catch {
  } finally {
    prfOut.fill(0);
  }
};

export async function loginWithPasskey(): Promise<PasskeySignIn> {
  store.set(authBusyAtom, true);
  let prfOut: Uint8Array | null = null;
  try {
    const [login, passkey] = await loadPasskeyLogin();
    const begin = await api.passkeyLoginBegin();
    const cred = (await navigator.credentials.get({
      publicKey: login.loginGetOptions({ rpId: begin.rp_id, challenge: login.b64u.decode(begin.challenge), timeout: begin.timeout_ms })
    })) as PublicKeyCredential | null;
    if (!cred) return { result: 'cancelled' };
    prfOut = login.loginPrf(cred);
    const r = await api.passkeyLogin(login.assertionBody(cred));
    store.set(meAtom, r.name);
    store.set(myIdAtom, r.id);
    void fillMeInfo();
    if (prfOut) {
      void unlockLater(passkey.credHashOf(new Uint8Array(cred.rawId)), prfOut);
      prfOut = null;
    }
    return { result: 'ok' };
  } catch (err) {
    const name = err instanceof Error || (typeof DOMException !== 'undefined' && err instanceof DOMException) ? (err as Error).name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') return { result: 'cancelled' };
    return { result: 'failed', word: err instanceof ApiError ? messageOf(err) : 'use your password instead' };
  } finally {
    prfOut?.fill(0);
    store.set(authBusyAtom, false);
  }
}

export function signup(name: string, password: string, turnstileToken?: string): Promise<boolean> {
  return attempt(() => api.signup(name.trim().toLowerCase(), password, turnstileToken));
}

export async function register(name: string, password: string, turnstileToken?: string): Promise<'ok' | 'taken' | 'failed'> {
  store.set(authBusyAtom, true);
  store.set(authErrorAtom, '');
  try {
    const r = await api.signup(name.trim().toLowerCase(), password, turnstileToken);
    store.set(meAtom, r.name);
    void fillMeInfo();
    return 'ok';
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) return 'taken';
    store.set(authErrorAtom, messageOf(err));
    return 'failed';
  } finally {
    store.set(authBusyAtom, false);
  }
}

export async function logout(): Promise<void> {
  try {
    await api.logout();
  } catch {
  }
  await wipeShield();
  store.set(meAtom, null);
  store.set(myIdAtom, null);
  store.set(renamedAtAtom, null);
  store.set(heldNamesAtom, []);
  store.set(oauthVerifiedAtom, false);
}

export async function logoutAll(): Promise<void> {
  try {
    await api.logoutAll();
  } catch {
  }
  forgetMe();
}

export function clearAuthError() {
  store.set(authErrorAtom, '');
}

export type AuthMode = 'login' | 'signup';

export const authDialogAtom = atom<AuthMode | null>(null);

export function openAuthDialog(mode: AuthMode) {
  store.set(authErrorAtom, '');
  store.set(authDialogAtom, mode);
}

export function closeAuthDialog() {
  store.set(authDialogAtom, null);
}

export const passwordBusyAtom = atom(false);
export const passwordStatusAtom = atom('');

export async function changePassword(old: string, next: string): Promise<boolean> {
  store.set(passwordBusyAtom, true);
  store.set(passwordStatusAtom, '');
  try {
    await api.changePassword(old, next);
    store.set(hasPasswordAtom, true);
    return true;
  } catch (err) {
    store.set(passwordStatusAtom, `not changed: ${messageOf(err)}`);
    return false;
  } finally {
    store.set(passwordBusyAtom, false);
  }
}

export function clearPasswordStatus() {
  store.set(passwordStatusAtom, '');
}

export const RENAME_DAYS = 30;

export const renameBusyAtom = atom(false);
export const renameStatusAtom = atom('');

export const renameAgainAtom = atom((get) => {
  const at = get(renamedAtAtom);
  if (!at) return null;
  const again = new Date(at).getTime() + RENAME_DAYS * 86400_000;
  return again > Date.now() ? new Date(again) : null;
});

export const renameDaysLeftAtom = atom((get) => {
  const again = get(renameAgainAtom);
  return again ? Math.max(1, Math.ceil((again.getTime() - Date.now()) / 86400_000)) : null;
});

export async function renameMe(name: string, password: string): Promise<boolean> {
  store.set(renameBusyAtom, true);
  store.set(renameStatusAtom, '');
  try {
    const r = await api.rename(name.trim().toLowerCase(), password);
    store.set(renamedAtAtom, r.renamed_at);
    store.set(meAtom, r.name);
    void fillMeInfo();
    return true;
  } catch (err) {
    store.set(renameStatusAtom, messageOf(err));
    return false;
  } finally {
    store.set(renameBusyAtom, false);
  }
}

export function clearRenameStatus() {
  store.set(renameStatusAtom, '');
}

export const oauthProvidersAtom = atom<OAuthProvider[] | undefined>(undefined);

let providersAsked: Promise<void> | null = null;

export function loadOAuthProviders(): Promise<void> {
  if (!providersAsked) {
    providersAsked = api
      .oauthProviders()
      .then((r) => store.set(oauthProvidersAtom, r.providers))
      .catch(() => {
        store.set(oauthProvidersAtom, []);
        providersAsked = null;
      });
  }
  return providersAsked;
}

export function oauthStartUrl(provider: OAuthProvider, link = false): string {
  return `/api/oauth/${encodeURIComponent(provider)}/start${link ? '?link=1' : ''}`;
}

export function refreshMeInfo(): Promise<void> {
  return fillMeInfo();
}
