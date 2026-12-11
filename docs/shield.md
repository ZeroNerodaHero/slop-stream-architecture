# Shield: operator notes

Shield is end-to-end encryption for DMs and private groups. Each account has 12 words that derive its keys on the device; the server stores public keys, sealed envelopes and encrypted files, never a phrase, a private key, a group key or decrypted text. This page is for running it. The CSP it depends on is in `csp.md`, the route limits in `rate-limits.md`.

## Flags

All read once at startup into `AppState.shield` (`api/src/shield.rs`, `Config::from_vars`) and sent to clients by `GET /api/shield/config`. A flag is on when it is `1`, `true` or `on`. Each is a pass-through in the api service's `environment:` in `docker-compose.yml` and an empty line in `.env.example`.

| Flag | Default | When off |
|---|---|---|
| `SHIELD_KEYS` | off | No setup or unlock UI. The key routes are 404. |
| `SHIELD_DMS` | off | No toggle in DMs. Sealed send, the toggle, the nudge and `delete-plaintext` are 404. Sealed rows already stored still load and decrypt. |
| `SHIELD_MEDIA` | off | No attachments while a thread or group is private. `GET /api/shield/blobs/{id}` keeps working for files already sent. Also off while `SHIELD_TOKEN_KEY` is empty. |
| `SHIELD_GROUPS` | off | No "make private". Groups that are already private stay readable and keep sending sealed lines, so no group is stranded. |
| `SHIELD_UNFURL` | off | No link preview cards in sealed messages. |
| `SHIELD_PASSKEYS` | off | No passkey unlock UI, no recovery-kit setup, copy as before. `/api/shield/passkeys*` are 404. Rows already stored stay (never wiped on rollback). Needs `SHIELD_KEYS`. |
| `SHIELD_LINK` | off | No "link a phone", no "scan qr code". `/api/shield/links*` are 404. Needs `SHIELD_KEYS`. |
| `SHIELD_OPTIN` | off | Shield in a DM goes on and off from one side, as before, and nothing below "Opt-in shield" applies. `/api/dm/{name}/shield/request`, `/cancel` and `/decline` are 404. Needs `SHIELD_KEYS` and `SHIELD_DMS`. |
| `SHIELD_RP_ID` | `nodentity.xyz` | The WebAuthn relying party id passkeys are made for, sent as `rp_id` in `/api/shield/config`. Local dev sets `localhost`. Changing it strands every passkey already added. |
| `SHIELD_ALLOW_NAMES` | empty | Comma-separated account names allowed to use Shield before launch. Empty means everyone once a flag is on. Anyone else gets the same 404 as flag off. |
| `SHIELD_GROUP_MAX_MEMBERS` | `500` | Largest group that can be made private. |
| `SHIELD_TOKEN_KEY` | empty | Secret. The 32-byte Ed25519 seed (base64url, no padding) that signs media moderation tokens. Media stays off without it. |

With every flag off the only new request a client makes is `GET /api/shield/config`.

### Passkey unlock

With `SHIELD_PASSKEYS` on, a device can wrap the 64-byte root seed under a passkey's WebAuthn PRF output and store the 80-byte blob in `shield_passkeys` (migration `0047`). The server never sees the PRF output, the wrapping key or the seed, and never verifies an assertion: a passkey unlocks private messages only, it never logs anyone in. Every add and remove writes a `shield` inbox notification to the owner and sends a `shield_unlock {what: "passkeys"}` frame to the owner's own sockets. A key change (new words) deletes the passkey rows for the old kid; turning Shield off deletes them all. Logs carry only the first 4 bytes of the cred hash in hex.

Unlocked devices also keep a sealed copy of the seed (`link` in the IndexedDB `self` row, under a fresh non-extractable AES key per unlock) so they can add a passkey or link a phone later. Settings has a per-device toggle, "this device can link phones", that deletes it. Logout and lock wipe it with everything else.

### Phone link (QR)

With `SHIELD_LINK` on, any unlocked device can hand the root seed to a locked phone of the same account: settings, private messages, "link a phone". The giver shows a QR (`https://<origin>/link#<b64u(1 ‖ 2 ‖ link_id ‖ qs)>`, byte mode, version 5-M for nodentity.xyz) and a typed code `HANDLE-TS` in Crockford base32. The phone scans it in the unlock sheet ("scan qr code", BarcodeDetector or `jsqr@1.4.0` in a lazy chunk), opens it with its own camera app (`/link`), or types the code. Both screens show the same 4 emoji and 8 digits; the giver taps "codes match, give keys" after a 3 s hold (and a "the codes match" tick on the typed path), and the seed goes over in one AES-GCM ciphertext bound to the account, the link, both ephemeral keys and the path. `qs` and the typed half of the code never reach the server; `/link` reads the fragment once and replaces the address with `/link`.

The server keeps each link only in Redis (`api/src/shield_link.rs`, no migration): `shield:link:<id>` (a hash), `shield:linkh:<HANDLE>` and `shield:linka:<user id>` (one live link per account; a new one cancels the old), all with a 120 s TTL set once and never extended. Every transition is one Lua `EVAL`. States: `new → open → joined → revealed → sealed → done`, and any state to `gone`. The link is created in `new` and moves to `open` when the giver posts its commitment (`POST /api/shield/links/{id}/commit`), because the commitment hashes the server-chosen `link_id`; only an `open` link can be joined. Join is one-shot (a second join is a 409 with no change), only from another session of the same account (another account gets the same 404 as an unknown code; the giver's own session gets 409 "scan this with your other device"). Reveal and seal only from the giver's session, done only from the phone's; three wrong-session or out-of-order calls kill the link. On reveal the server checks `SHA-256("nodentity/shield/v1/link-commit" ‖ link_id ‖ epk) == commit` and kills the link on a mismatch; the phone checks it again. `ct` goes only to the phone's session on `GET` and never into a frame. `done`, cancel and mismatch delete the keys and leave a tombstone `shield:linkg:<id>` (`<user id>|<reason>`, the link's remaining TTL) so both sides can tell "stopped" from "expired". Frames are `shield_link {link_id, state, epk, peer, via?, reason?}` to the account's own sockets; a client with no socket polls `GET /api/shield/links/{id}` every 2 s. The peer is a coarse device ("Safari on iPhone", from the user agent) and place (`cf-ipcity`, `CF-IPCountry`), kept only in the link hash. On done the owner gets a `shield` inbox notification naming the phone's device and place. Logs carry only `shield link <state> (<first 4 bytes of link_id in hex>)`.

### Opt-in shield

With `SHIELD_OPTIN` on (and `SHIELD_KEYS`, `SHIELD_DMS`, the allowlist), a DM's shield needs both people. One asks, the other accepts; nobody turns it on alone.

- **Ask.** `POST /api/dm/{name}/shield/request`. Only a friend (`friend_of`), only with a current key (409 `set up private messages first`; the other side may have no keys yet, their accept screen sends them to set up). The pending ask is a row in `dm_shield_requests` (migration `0048`): one per pair, `(a, b)` with `a < b`, `requested_by`, `requested_at`. A row older than 7 days counts as gone in every query and is overwritten by the next ask; nothing sweeps it. Asking again is a no-op (200, same `at`, no second notification). Asking while the other side's ask is live is a 409 with `{pending: {by, at}}` so the client shows accept instead. Asking while the shield is on is a 409 `already on` with the state. A fresh ask writes a `dm` inbox notification ("wants to turn on shield") to the other person.
- **Cancel / decline.** `POST /api/dm/{name}/shield/cancel` (only who asked, else 403) and `POST /api/dm/{name}/shield/decline` (only the other one, else 403); 404 when there is no live ask. A decline sets `shield:optin:declined:<lo>:<hi>:<requester>` (`EX 3600`) and that requester's next ask to that person is a 429 `try again later` until it expires. Neither writes a DM row.
- **Accept** is the existing `PUT /api/dm/{name}/shield` with `on: true` and the sealed `shield_on` control envelope. It needs a live ask from the *other* person: none is a 409 `{error: "ask first", code: "ask_first"}`, your own is a 409 `{code: "yours"}`. The ask is deleted in the same transaction as the `shield_on` notice row and the `dm_shield` upsert, so a second accept (another tab, a retry) finds no ask, sees the shield on and answers 200 with the current state, writing nothing.
- **Off.** `PUT` with `on: false` is a 409 `{error: "shield stays on", code: "stays_on"}` for both people. Once both agreed, the conversation cannot downgrade itself: no silent turn-off by either side and no ask-again loop. `DELETE /api/shield/keys` (reset Shield in settings) still turns every one of the caller's threads off, as before. One chat at a time goes off from settings > security > shielded chats: `POST /api/dm/{name}/shield/off` with `{sealed}` (the sealed `shield_off` control envelope), friends only, either side, the same `rl:dmshield:<id>` limit. It writes the `shield_off` notice row and the `dm_shield` update in one transaction and answers like `PUT` (`{on: false, by, at, id}`); already off is a 200 with the current state and writes nothing. Turning it back on needs a new ask. The list itself is `GET /api/dms` (`shield_on` per thread).
- **Reads.** `GET /api/dm/{name}` adds `shield.pending` (`{by, at}` or `null`) and `shield.optin: true`, only when the gate passes. Rows already `enabled` in `dm_shield` stay shielded with the flag on or off; with the flag off `PUT` is unilateral on/off exactly as before.
- **Frames.** `dm_shield_req {from, to, by, at, state}` to both people's sockets, `state` one of `pending` (an ask), `none` (cancelled or declined) or `on` (accepted, alongside the usual `dm` frame with the `shield_on` notice).
- The server sees who asked whom and when. An ask, a cancel and a decline carry no crypto; an accept carries only the sealed envelope it always did.

In the app: the lock in a DM's header asks (a moody full-screen "shield this chat" screen), shows a waiting lock while your ask is out, and turns into a card above the composer for the other person ("{name} wants shield", view). Locked devices see new messages as "locked. tap to unlock".

### Permissions-Policy

Passkeys and the phone scanner need WebAuthn and the camera on our own origin. Keep `Permissions-Policy` unset (the default allows both same-origin). If one is ever added to `frontend/Caddyfile`, `Caddyfile.edge` or the Tauri config, it must include `camera=(self), publickey-credentials-get=(self), publickey-credentials-create=(self)`. `frontend/scripts/permissions-policy.sh` (run by `npm run lint`) fails on any `Permissions-Policy` line in the Caddyfiles without all three.

### Making `SHIELD_TOKEN_KEY`

```sh
openssl rand 32 | basenc --base64url | tr -d =
```

Put the output in the hub `.env` only (the edge VM, which hands it to the api node). Never commit it, paste it in a ticket or log it. The api publishes the matching public key as `moderation_keys: [{mkid, ed25519}]` in `/api/shield/config`. Changing the key makes tokens signed by the old one fail to verify on clients, so files already sent show "media couldn't be verified"; only rotate it if it leaked.

## Rollout

Phases from the spec, each behind its flag and the allowlist: keys, then DMs, then media and previews, then groups. Turning a flag on is an edit to the hub `.env` on the edge, then `sudo -n ./scripts/slop-node --refresh-secrets` on the api node so it fetches the new values and recreates `api`. Clearing `SHIELD_ALLOW_NAMES` is the launch.

## Rollback runbook

The rule is **read-only, never wipe**. Turning a flag off stops new use and keeps every ciphertext readable.

1. Turn `SHIELD_DMS` and `SHIELD_GROUPS` off first and recreate `api`. Clients lose the toggle and the flip on the next config fetch; existing sealed DMs and private groups stay readable, and private groups keep working.
2. Only then roll code back if needed. Every Shield migration is additive and old code ignores the new columns and tables. Old code shows a sealed DM row as an empty line, which is why step 1 comes first.
3. Leave `SHIELD_KEYS` on if anyone already has keys, so they can still unlock on a new device and read their history.
4. Never drop, truncate or `DELETE` from `shield_keys`, `shield_key_history`, `dms` (sealed rows), `dm_shield`, `shield_blobs`, `sealed_lines`, `group_epochs` or `group_key_wraps`, and never empty the S3 prefix for encrypted files. There is no copy anywhere else: a wiped row is a message nobody can ever read again.
5. To get back to normal, turn the flags on again. Nothing needs to be re-run.

## What the server can and cannot see

It **cannot** see:

- the text of a sealed DM or group line, replies, mentions inside the envelope, or link preview cards;
- the bytes of an encrypted file, except one pass through `POST /api/shield/media/check` in memory for moderation (the edge sees that upload in transit, and OpenAI sees the images and video frames it is asked to classify);
- a phrase, a private key, a group key or a cache key.

It **can** see:

- who talks to whom and when, message sizes (padded to buckets), counts, media counts and padded sizes, reactions (the emoji on a message id), read marks, deletes, shield on/off, group membership, keepers, epochs and invite use;
- the sha256 of each checked file (`uploads`, kept for abuse matching);
- the URLs a sender previews when link previews are on (fetched by `/api/shield/unfurl`, not stored or logged);
- group mention targets, by name, so the inbox can say "mentioned you".

Gaps that stay open:

- Whoever controls the origin can serve JavaScript that reads keys and plaintext. The CSP narrows this; a web app cannot close it.
- The server could swap a public key unless two people compare safety codes (emoji, digits or the QR in the safety code dialog). The pinned-key "keys changed" notice catches a swap after first contact.
- The server can drop, delay or withhold a message or a deletion. Signatures stop forgery and replay, not suppression.
- No forward secrecy. A leaked phrase reads everything stored for that account.
- A lost phrase loses all private history. There is no recovery by design. Setup is a modal: the user writes the 12 words down (no download or print) and confirms 2 of them.

## Deleting old plaintext

`POST /api/dm/{name}/delete-plaintext` deletes the caller's own plaintext lines in one thread: `from_id = me AND sealed IS NULL AND notice IS NULL AND call IS NULL`. It never touches the other person's lines, sealed lines, notices or calls. It works in batches of 500 through the same media cleanup as a single delete, publishes one `dm_delete_many {from, to, ids}` frame per batch to both sides, and answers `{deleted: n}`. It is behind `SHIELD_DMS` and the allowlist, and limited to 5 an hour per account (`rl:dmpurge:<id>`). In the app it is the bin button on the "private" bar of a thread whose shield is on.

## Monitoring

Counts only, never content. Grep the api log:

| What | Log line |
|---|---|
| Sealed DM sends | `sealed dm to` |
| Sealed group sends | `sealed line in` |
| 409 keys changed | `shield refused: keys changed` |
| 409 stale epoch | `shield refused: stale epoch` |
| Media checks by verdict | `shield media check:` |
| Encrypted bytes uploaded | `shield blob:` |
| Sweeper | `shield sweep:` |
| Key rotations | `keys rotate after a` and `epoch` |
| Plaintext purges | `plaintext dms to` |
| Passkeys added and removed | `shield passkey added`, `shield passkey removed` |
| Passkeys dropped by a key change | `shield passkeys dropped on key change` |
| Phone links by step | `shield link new`, `open`, `joined`, `revealed`, `sealed`, `done`, `gone` |
| Opt-in shield asks | `shield request to`, `shield request to … cancelled`, `shield request from … declined`, `shield request from … accepted` |
| CSP reports by directive | `csp report` |

Not in the log, checked by hand:

- rotation time: `SELECT name, now() - shield_rotate_since FROM groups WHERE shield_rotate_since IS NOT NULL;` (should be empty or seconds old);
- join requests waiting over a day: `SELECT group_name, count(*) FROM group_join_requests WHERE requested_at < now() - interval '24 hours' GROUP BY 1;`;
- events stream memory: `redis-cli MEMORY USAGE events` (sealed facts are up to ~16 KiB each, so 1000 entries is at most ~16 MiB).

Nothing Shield logs may carry an envelope, inner text, a key, a token string or a phrase. `frontend/src/infra/report.ts` redacts keys named `sealed`, `sealedMedia`, `env`, `text`, `key`, `iv`, `token` and `phrase` before an error report leaves the browser.
