import { sha256 } from '@noble/hashes/sha2.js';

import type { LoginPasskeyAssertion, LoginPasskeyBody, ShieldPasskey } from '../api.ts';
import { b64u, type Bytes, L, sameBytes } from './codec.ts';
import { openSeed, PasskeyError, prfInput, prfOutput, rowFor } from './passkey.ts';

export { b64u };

export const LOGIN_PRF_SALT = sha256(L('nodentity/shield/v1/login-prf-salt')) as Bytes;
const TIMEOUT = 120000;

export const isLoginSalt = (prfSalt: string): boolean => sameBytes(b64u.decode(prfSalt), LOGIN_PRF_SALT);

const loginPrfExtension = () => ({ prf: { eval: { first: prfInput(LOGIN_PRF_SALT) } } }) as AuthenticationExtensionsClientInputs;

export const loginGetOptions = (o: { rpId: string; challenge: Uint8Array; timeout?: number }): PublicKeyCredentialRequestOptions => ({
  rpId: o.rpId,
  challenge: o.challenge as Bytes,
  userVerification: 'preferred',
  allowCredentials: [],
  extensions: loginPrfExtension(),
  timeout: o.timeout ?? TIMEOUT
});

export const loginCreateOptions = (o: { rpId: string; userId: Uint8Array; name: string; challenge: Uint8Array; exclude: string[]; timeout?: number }): PublicKeyCredentialCreationOptions =>
  ({
    rp: { id: o.rpId, name: 'nodentity' },
    user: { id: o.userId as Bytes, name: o.name, displayName: o.name },
    challenge: o.challenge as Bytes,
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
      { type: 'public-key', alg: -8 }
    ],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
    excludeCredentials: o.exclude.map((id) => ({ type: 'public-key' as const, id: b64u.decode(id) })),
    hints: ['client-device'],
    extensions: loginPrfExtension(),
    timeout: o.timeout ?? TIMEOUT
  }) as PublicKeyCredentialCreationOptions;

export const loginPrfCheckOptions = (o: { rpId: string; challenge: Uint8Array; credId: string; transports: string[] }): PublicKeyCredentialRequestOptions => ({
  rpId: o.rpId,
  challenge: o.challenge as Bytes,
  userVerification: 'preferred',
  allowCredentials: [{ type: 'public-key', id: b64u.decode(o.credId), transports: o.transports as AuthenticatorTransport[] }],
  extensions: loginPrfExtension(),
  timeout: TIMEOUT
});

const bytesOf = (b: ArrayBuffer | ArrayBufferView): Bytes =>
  (b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))) as Bytes;

type PrfResults = { enabled?: boolean; results?: { first?: unknown } };

export const prfResultsOf = (cred: PublicKeyCredential): PrfResults => ((cred.getClientExtensionResults() as { prf?: PrfResults }).prf ?? {}) as PrfResults;

export const loginPrf = (cred: PublicKeyCredential): Bytes | null => {
  try {
    return prfOutput(prfResultsOf(cred).results?.first);
  } catch {
    return null;
  }
};

export const assertionBody = (cred: PublicKeyCredential): LoginPasskeyAssertion => {
  const r = cred.response as AuthenticatorAssertionResponse;
  if (!r.userHandle) throw new PasskeyError('none');
  return {
    cred_id: b64u.encode(bytesOf(cred.rawId)),
    client_data: b64u.encode(bytesOf(r.clientDataJSON)),
    auth_data: b64u.encode(bytesOf(r.authenticatorData)),
    signature: b64u.encode(bytesOf(r.signature)),
    user_handle: b64u.encode(bytesOf(r.userHandle))
  };
};

export const registerBody = (cred: PublicKeyCredential, label: string): LoginPasskeyBody => {
  const r = cred.response as AuthenticatorAttestationResponse;
  return {
    cred_id: b64u.encode(bytesOf(cred.rawId)),
    client_data: b64u.encode(bytesOf(r.clientDataJSON)),
    attestation_object: b64u.encode(bytesOf(r.attestationObject)),
    label
  };
};

export type LoginUnlock = { row: ShieldPasskey; seed: Bytes };

export const seedFromLogin = async (o: { passkeys: ShieldPasskey[]; credHash: Uint8Array; prfOut: Uint8Array | null; accountId: string; kid: string | null }): Promise<LoginUnlock | null> => {
  if (!o.prfOut || !o.kid) return null;
  const row = rowFor(o.passkeys, o.credHash);
  if (!row || row.kid !== o.kid || !isLoginSalt(row.prf_salt)) return null;
  try {
    return { row, seed: await openSeed(row, o.credHash, o.prfOut, o.accountId) };
  } catch {
    return null;
  }
};
