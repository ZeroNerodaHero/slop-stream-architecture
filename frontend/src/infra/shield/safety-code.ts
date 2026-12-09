import { sha256, sha512 } from '@noble/hashes/sha2.js';

import { cat, L, uuid16 } from './codec.ts';

export const EMOJI = ['🐶','🐱','🦊','🐻','🐼','🐨','🐯','🦁','🐮','🐷','🐸','🐵','🐔','🐧','🐦','🦆','🦉','🐺','🐴','🦄','🐝','🦋','🐌','🐞','🐢','🐍','🐙','🦀','🐠','🐬','🐳','🦈','🌵','🌲','🌴','🍀','🍁','🍄','🌻','🌙','⭐','🔥','🌈','❄️','💧','🍎','🍋','🍌','🍉','🍇','🍓','🍒','🍑','🍍','🥕','🌽','🍕','🍩','🎈','🎁','⚽','🎸','🚀','⚓'];

export type Party = { userId: string; ed25519: Uint8Array; x25519: Uint8Array };

export const fingerprint = (p: Party): Uint8Array => {
  let h = sha512(cat(L('nodentity/shield/v1/fp'), new Uint8Array([0]), uuid16(p.userId), p.ed25519, p.x25519));
  for (let i = 0; i < 5200; i++) h = sha512(cat(h, p.ed25519, p.x25519));
  return h.slice(0, 30);
};

const digits = (fp: Uint8Array) =>
  Array.from({ length: 6 }, (_, i) => {
    let v = 0n;
    for (let j = 0; j < 5; j++) v = (v << 8n) | BigInt(fp[i * 5 + j] ?? 0);
    return String(v % 100000n).padStart(5, '0');
  }).join(' ');

export const safetyCode = (a: Party, b: Party): { emoji: string[]; numeric: string } => {
  const [p, q] = [a, b].sort((x, y) => x.userId.localeCompare(y.userId));
  const fp1 = fingerprint(p!);
  const fp2 = fingerprint(q!);
  const h = sha256(cat(L('nodentity/shield/v1/emoji'), fp1, fp2));
  let bits = 0n;
  for (let i = 0; i < 9; i++) bits = (bits << 8n) | BigInt(h[i] ?? 0);
  const emoji = Array.from({ length: 12 }, (_, i) => EMOJI[Number((bits >> BigInt(66 - 6 * i)) & 63n)] ?? '');
  return { emoji, numeric: `${digits(fp1)} ${digits(fp2)}` };
};
