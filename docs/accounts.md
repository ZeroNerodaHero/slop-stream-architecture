# accounts

username + password, in postgres, and/or a linked Google or Discord login (see
"google, discord, twitch, kick" below). optional: nobody has to log in.

## the short answer

- the browser does **not** encrypt or hash the password. https already encrypts the trip.
- the api hashes it with **argon2id** and forgets the original. the database only ever sees the hash.
- a stolen database gives names, bios and argon2 hashes. argon2 is built to make those slow to crack.

```mermaid
flowchart LR
  b[browser types it] -->|https| api[api hashes it, forgets it]
  api -->|hash only| db[(postgres)]
```

## who you are

```mermaid
flowchart LR
  anon[no account] --> box[the name box in the bottom left panel. lives in your browser]
  box --> chat[your chat nick]
  box --> live[your go-live default]
  acct[account] --> yours[the name is yours. nobody else can use it]
```

- **without an account** you are the name in the bottom left panel. it is in localstorage. any name nobody owns is free: go live as it, chat as it, save its status, its page and its pictures.
- **with an account** the name is claimed. only your login can go live as it, change its status or its page, or talk as it in chat. an anonymous nick equal to a claimed name is refused. a `✓` next to a name on home and on watch means a login is behind it; in chat the name's colour says it instead (a login blue, an anonymous nick red, the streamer green).
- a name someone used without an account (a `streamers` row with no hash) is claimed by the first signup. the status, the page and the pictures stay.

## why not hash in the browser

it feels safer. it is not.

- whatever the browser sends **is** the password. if it sends a hash, a thief with the database logs in with the hash. nothing gained.
- the browser would have to ask for the salt first. that tells anyone which names exist.
- browsers are slow at argon2, so you would pick weak settings. the server picks strong ones.
- it only protects against the api logging its own request bodies. so: the api never logs bodies.

if the server must truly never see the password, that is a pake (opaque). a bank thing, not a test stream thing.

## what a breach gets

| they steal | they get | because |
|---|---|---|
| the database | names, bios, argon2 hashes, sha256 of login tokens | hashes are slow to crack. the token hashes are useless on their own |
| the wire | nothing | https |
| a laptop with the site open | that one login, until it is logged out | the cookie is httponly. scripts cannot read it. `logout-all` kills it |
| the vps | everything live | same as before accounts. no plan fixes that one |

## the pieces

```mermaid
flowchart TB
  signup[sign up] --> hash[argon2id]
  hash --> row[streamers row with password_hash]
  login[log in] --> verify[argon2 verify]
  verify --> tok[random 32 byte token]
  tok -->|sha256| logins[(logins table)]
  tok -->|httponly cookie| browser
  browser -->|cookie on every call, and on the chat handshake| api
  api -->|sha256, lookup| logins
```

- **argon2id**, rust `argon2` crate. 19 mib, 2 passes, 1 lane (owasp's numbers). the stored string carries salt and settings, so settings can change later. ~50 ms each, in `spawn_blocking`, at most 4 at a time (a semaphore): a burst of logins waits its turn instead of taking 19 mib each at once.
- **salt**: 16 random bytes from the os, made at signup and at every password change, stored inside the hash string. not a secret; it makes every hash unique so one cracking run cannot cover two people.
- **login token**: 32 random bytes, hex, in a cookie. the database stores its sha256. no secret key anywhere, nothing to rotate, nothing to leak.
- **cookie**: `login=<token>; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax` (30 days, fixed). one origin for pages, api, chat and video, so no cors and no cookie domain. `Secure` still sets on `http://localhost`, so `npm run dev` works.
- **csrf**: `SameSite=Lax`. a form on another site cannot post with the cookie. the one route that acts without it is `logout` (it clears the cookie), so that one also reads the browser's `Sec-Fetch-Site`: `cross-site` or `same-site` is 403. no header (curl, the tests) passes.
- **many devices**: a new login does not end the old ones; a phone and a laptop are both you. `logout-all` and a password change are what end them. a name's expired rows are swept when it logs in again; `last_seen` moves at most once an hour, so a logged-in page is reads, not a write per request.
- **no jwt**. same origin, one database, and a row can be deleted. a jwt cannot be logged out.

## rules

- name: what it is everywhere. `a-z 0-9 _ -`, 1 to 32. already lowercase, so no two spellings of one name. behind it a uuid that never changes (`ids.md`), so a login can change its name once a month and keep its logins, groups and pictures; the old name is held for it 30 days.
- reserved: `dummy-*` stays with the dummy box.
- password: unicode normalised (nfkc) first, then measured, the same way at signup, login and password change, so a phone and a laptop type the same thing and what signup took can log in. 8 to 128 characters everywhere. a new one (signup, password change) also needs at least one number and one symbol (anything not a letter, a number or a space): `password: 8 to 128 characters, with at least one number and one symbol` as a 400 otherwise, and the forms say what is missing as it is typed (`frontend/src/infra/password.ts`). logging in asks only the length, so a password made before that rule still works.
- the hash: argon2id, its settings one set of constants in `auth.rs`. a right password on a hash made on other settings (algorithm, version, memory, passes, lanes) is hashed again on today's, in the same blocking job, and stored only if the old hash is still the one there (`UPDATE ... WHERE id = $1 AND password_hash = $2`), so raising the cost moves every account over at its next login and never undoes a password change made in between.
- same error for wrong name and wrong password: `wrong name or password`, and a verify against a fixed decoy hash when the name does not exist, so the timing matches too. that hides *which* of the two was wrong, nothing more: whether a name has an account is public (`GET /api/streamers/<name>` says `verified`, home and watch show the `✓`, an anonymous chat nick on a claimed name is told so). it has to be, the `✓` is the point.
- rate limits in redis, counted *before* the password is checked, so a burst of parallel tries cannot all slip past a zero: 10 tries per name from one ip per 15 min (a right one clears it; wrong `old` passwords on `/api/password` count on the same key), 100 tries per ip per 15 min, 20 signups per ip per hour. the ip is caddy's `X-Forwarded-For`. per name *and* ip, not per name: a stranger's ten wrong guesses lock the stranger out of your name, not you. the cost: an attacker with many ips gets ten guesses from each; argon2 at ~50 ms and 4 at a time is the wall then.
- the api never logs the body of `/api/login` or `/api/signup`.
- no email, so no password reset. `./scripts/deploy.sh passwd <name>` (`docker compose exec api api passwd <name>` underneath) prints a new random one, once, and logs every login of that name out. that is the reset.

## database

```sql
ALTER TABLE streamers ADD COLUMN IF NOT EXISTS password_hash text;     -- null = no account
ALTER TABLE streamers ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS logins (
  token_hash bytea PRIMARY KEY,                     -- sha256(token). never the token
  name text NOT NULL REFERENCES streamers(name) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS logins_name_idx ON logins (name);

-- since ids.md: the row has a uuid that never changes, and the login points at it, so the
-- name can change. `logins.name` stays one release (ON UPDATE CASCADE), then goes.
ALTER TABLE streamers ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE logins ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES streamers(id) ON DELETE CASCADE;
CREATE TABLE IF NOT EXISTS held_names (name text PRIMARY KEY, user_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE, until timestamptz NOT NULL);
```

`sessions` keeps meaning a stream, so the login rows are `logins`.

## api

| | route | does |
|---|---|---|
| POST | `/api/signup` | `{name, password}` → 201 `{id, name}` + cookie. 400, 403 `reserved name`, 409 `name taken` (another account's, or held after a rename), 429 |
| POST | `/api/login` | `{name, password}` → 200 `{id, name}` + cookie. 401 `wrong name or password`. 429 `too many tries. wait 15 minutes` |
| POST | `/api/logout` | 204. deletes the row, clears the cookie. 403 when the browser says it came from another site |
| POST | `/api/logout-all` | 204. deletes every row for the account. 401 without a login |
| GET | `/api/me` | `{id, name, renamed_at}`; every field `null` for nobody |
| POST | `/api/password` | `{old, new}` → 204. kills every other login. 401 without a login, 403 `wrong password`, 429 on the login counter |
| POST | `/api/name` | `{name, password}` → 200 `{id, name, renamed_at}`: the account's name changes, every login of it stays. once in 30 days, not while live; the old name is held 30 days. `ids.md` has the rules and the errors |

changed:

| | route | now |
|---|---|---|
| POST | `/api/streams/:name/go-live` | 403 `that name has an account. log in as it` when claimed and the cookie is not its owner. free names: like before. the dummy password path (`?password=` or `X-Dummy-Password`) is untouched |
| PUT | `/api/streamers/:name` | the same 403, and the same `reserved name` 403 as go-live for a `dummy-` name without `?password=` (the picture's PUT and DELETE too: a reserved name is never claimed, so without the gate it would be anyone's) |
| GET | `/api/streams`, POST `.../watch` | carry `verified` |
| ws | `/chat/:name` | the cookie names you; `hello` needs no nick then. an anonymous nick that is a claimed name gets `that name has an account. log in as it, or pick another` and the socket closes; a `dummy-` nick `that nick belongs to the fake streams. pick another`, the same way. lines carry `verified` |
| ws | `/ws` (video) | a publish frame carries the go-live `session` and `token`; video asks the api (`heartbeat`) that they are open for that name, else `not your stream`. so skipping go-live skips nothing |
| ws | `/events` (the gateway, `status.md`) | the cookie names the browser; `hello` needs no nick then. a guest's hello carries the nick, lowercased to a name; a claimed one gets `that name has an account. log in as it, or pick another` and the socket closes, like the chat's. only the name's own sockets are ever told its choice (`appear offline`); everyone else gets the derived word |
| PUT | `/api/streamers/:name/presence` | the bio's gate: a free name is anyone's, a claimed name its login's |

`stop` and `heartbeat` still take the session token: that is what an anonymous streamer has.

## pages

- `/login`, `/signup`: name, password, one button, a show toggle instead of a repeat box. `?next=` says where to land. the inputs carry `autocomplete="username"`, `"current-password"`, `"new-password"`, which is what makes password managers offer to save; they do more for the breach story than any code here.
- the panel pinned to the bottom left of every page, discord style: a picture made from the name (a coloured square with the first letter; no uploads yet), then the name box with `sign up · log in` under it, or your name + `✓` with the badge you picked under it (`#you-badge`, chat's badge chip; nothing, and the name alone, when you picked none), and at the row's far end boxed icon buttons, the settings gear and then log out (`#logout`, an icon with a `log out` tooltip), and the `go live` button on the right (not on `/live` itself). the picture, and a login's name, are links to your own page (`socials.md`).
- go live: no name box. a login streams as its account, a guest as the nick in the panel.
- chat: a login has no nick box; its name is blue where an anonymous nick's is red, and its lines wear the badges of its groups (`groups.md`).
- atoms: `meAtom` (`/api/me` once per page load; `undefined` until it answers; a failed ask is nobody for now and asked again on the next page, never remembered as "nobody"), actions `login`, `signup`, `logout`, `forgetMe` (the cookie died elsewhere: back to nobody). fetch sends the cookie on its own. nothing about the login is ever in localstorage.

## code

- `api/src/auth.rs`: hash, verify, token, cookie, the `Me` extractor (cookie → `Account { id, name }`), `may_act_as` (the one rule), rate limits, the seven routes (`/api/name` is the rename, `ids.md`), `api passwd`.
- `api/src/main.rs`: schema, the two guards, `verified` on the lists, the `passwd` dispatch.
- `api/src/chat.rs`: `Me` on the handshake, claimed nicks refused, `verified` on lines.
- `frontend`: `AuthPage`, `UserPanel` (mounted once by the router's `Shell`), `auth-atoms.ts`, the go-live seed, the chat changes, the `✓`s.
- `test/auth.js`: twenty steps, see `spec.md`.
- `video/src/main.rs`: `owns_stream`, the one call to the api's heartbeat that makes the socket honour the gate. the api decides; video checks that it did. (no signing: one http round trip on the same box is simpler than a second secret.)

## google, discord, twitch, kick

`api/src/oauth.rs`. a second way into the same accounts: the login it makes is the same
`logins` row and the same cookie (same flags) as a password login.

- **the flow.** authorization code with PKCE (S256) and a random `state`. `GET /api/oauth/{provider}/start` stores the state and the PKCE verifier in redis (`oauth:state:<state>`, 10 minutes) and in an HttpOnly, Secure, SameSite=Lax cookie on `/api/oauth` (`oauth_state`), then 303s to the provider. the callback needs the query `state` to equal the cookie's (a callback started in another browser is refused: no login csrf), takes the redis entry with one GETDEL (used once), trades the code for a token with the verifier and the client secret, and asks the provider's user endpoint over https who it is (google: the openid userinfo endpoint, so no id token is verified by hand).
- **who it is** is the provider's stable user id (google `sub`, discord `id`), in `oauth_identities (user_id, provider, provider_user_id, email, created_at)`, unique on `(provider, provider_user_id)` and on `(user_id, provider)` (one of each per account). never the email and never the display name: **an email that matches another account is never a reason to link.** the provider's email (only a verified one) is kept on the identity for later (resets, otp) and never shown to anyone, not even on `/api/oauth/identities`.
- **known identity:** logged in. **`?link=1` and still logged in as the account that started it:** linked to it (somebody else's provider account: refused). **unknown:** a pending signup in redis (`oauth:signup:<token>`, 15 minutes, its own HttpOnly cookie `oauth_signup`), the pages ask for a name (`/oauth?pick=<provider>`: a full-screen step with the generated face and `/watch/<name>` live, `GET /api/names/{name}` saying free or taken as you type, then a done screen with look around and go live), and `POST /api/oauth/signup {name}` makes the account under exactly the signup rules (name rule, `dummy-` reserved, held names refused, a claimed name is `name taken`, a free row is claimed with its followers, 20 signups per ip per hour), with the identity linked in the same transaction.
- **no password.** such an account's `password_hash` is `!no-password` (`auth::NO_PASSWORD`): not null, so every "has an account" check (`password_hash IS NOT NULL`: the ✓, claimed names, dms, admins) counts it; not a hash, so no typed password ever verifies against it. `/api/me` says `has_password: false`. it sets a first password from the security tab with its login alone (no `old`), and renames with its login alone (no `password`): the cookie is all it has.
- **unlinking** (`POST /api/oauth/{provider}/unlink`) is refused (409) when it would leave no way in: no password and nothing else linked. checked under `SELECT ... FOR UPDATE` on the account's row, so two unlinks at once cannot both pass.
- **config.** the api's environment (`.env` on the box, passed through `docker-compose.yml`):

  ```
  PUBLIC_URL=https://nodentity.xyz
  GOOGLE_CLIENT_ID=...
  GOOGLE_CLIENT_SECRET=...
  DISCORD_CLIENT_ID=...
  DISCORD_CLIENT_SECRET=...
  ```

  `PUBLIC_URL` is the origin people type (`https://...`, no path, no trailing slash). the callback each provider is told about is `{PUBLIC_URL}/api/oauth/{provider}/callback`, and it must be entered in the provider's console exactly:

  | provider | console | redirect / callback url |
  | --- | --- | --- |
  | google | console.cloud.google.com, apis & services, credentials, an oauth client id of type "web application" | `https://nodentity.xyz/api/oauth/google/callback` |
  | discord | discord.com/developers/applications, the app, oauth2, redirects ("public client" off) | `https://nodentity.xyz/api/oauth/discord/callback` |

  a provider without both values, or every provider without `PUBLIC_URL`, is off: no button, its routes answer with a "not set up" page, and the api log says which at boot (never the values). nothing crashes. a changed value needs the api restarted (read once at boot). google refuses a bare ip and plain http (localhost aside), so this needs the domain and its certificate.
- **scopes.** google `openid email profile` (and `prompt=select_account`), discord `identify email`.
- **twitch and kick.** they log in with the same `TWITCH_*` / `KICK_*` clients as destinations, with only identity scopes (twitch `user:read:email`, kick `user:read`), and come back to the callbacks destinations registered: `{PUBLIC_URL}/api/auth/{twitch,kick}/callback`. their `oauth_state` cookie is on `/api/auth` instead of `/api/oauth`, and that callback hands the request to the login code when the query `state` matches `oauth_state`, and to destinations otherwise.
- **one owner per twitch or kick account.** a twitch or kick account belongs to one slop login, whether it got there as a login (`oauth_identities`) or as a place to stream to (`stream_destinations`). logging in with one that somebody connected as a destination logs into them (and adds it as a way in). linking or connecting one that another login owns fails with "that twitch is already linked to another account", and a sign up never makes a second account for it. the database holds this too: a unique index on `stream_destinations (platform, external_id)` and a trigger on both tables that refuses a row whose account the other table gives to somebody else (migration `0025`).
- **one list.** `PROVIDERS` in `oauth.rs` is every provider the api knows: slug, env prefix, label, the three urls, the scope, any extra query pairs, and the function that reads the user endpoint's answer. a new provider (github, twitch again, ...) is one entry there, its two env vars (and the two lines in `docker-compose.yml`), and its callback in its console; the routes, the buttons, the security tab and the verified mark go by the list. the pages have a label and an icon per slug (`frontend/src/infra/oauth.ts`, `OAuthButtons.tsx` `ProviderIcon`) and fall back to the slug and a plain icon for one they do not know. the database has no list: `oauth_identities.provider` is checked for a slug's shape only (`schema.sql`). twitch and kick are back as logins, sharing their client with destinations (`destinations.md`).
- **verified.** an account with at least one provider linked is *verified*: a blue badge (`OAuthMark.tsx`, tooltip "verified: a Google or Discord login is linked to this account") beside the name, next to the `✓` (which only says the name has an account). any provider counts, a future one too. it is worked out where it is read, never stored: `oauth.rs` `linked_sql!("s")` is `EXISTS (SELECT 1 FROM oauth_identities oi WHERE oi.user_id = s.id)`, put in the query that already reads the `streamers` row, so a list is still one query (no n+1) and the mark cannot drift from the links: unlink the last one and it is gone on the next read. the unique `(user_id, provider)` index is the one it probes (user_id leads), so no new index. on the wire it is `oauth_verified` (the name `verified` was taken by the ✓):
  - `GET /api/me` (yours; the security and profile tabs), `GET /api/oauth/identities`.
  - `GET /api/streamers/:name` (the profile popup, the person card), `GET /watch/:name`'s grant (the watch page title; live, only when the stream is the account's own session, the ✓'s rule).
  - chat lines, live and history (`chat.rs` `face_now` at the say, written to the stream as `o`; `with_faces` out of redis and history.rs's join out of postgres re-read it as the row is now, the way the picture is): beside the speaker's name.
  - `GET /api/search`, `/api/people`, `/api/recent`, `/api/following`: the rows in search, /people's list, home's recently offline, and the sidebar's followed list.
  - not yet: home's live cards (the `live` fact), dms, the inbox, the server-rendered watch shell.
- **pages.** "continue with Google / Discord" (with the provider's icon) under the log in / sign up forms and the security tab's (only the providers turned on). `/oauth` (`OAuthPage.tsx`) is where the api sends the browser back: `?done`, `?linked`, `?pick` (the name box), `?error=<words>`; logged in or linked, it goes back to the page the trip started on (`infra/oauth.ts`, session storage), and a link started in settings opens the settings on security again.
- **linking from settings.** settings, security, "linked logins": every provider turned on, with its icon. not linked: `link Google` (a trip to the provider with `?link=1`, and back to the tab). linked: `linked` and `unlink`, which asks `sure?` first. the last way in (no password, one provider) cannot be unlinked: the row says so instead of offering the button, and the api refuses it anyway (409). a line on top says whether the account is verified and how to be. the profile tab, under the username, says `link Google or Discord to get the blue verified mark` with a way to the security tab until the account is.
- **rate limits.** start, callback, signup and unlink are the `oauth` tier: 30 per ip per minute (`rate-limits.md`).

## not here

- email, reset links, 2fa (oauth identities keep a verified email for when they come)
- github or other providers. one more entry in `PROVIDERS` in `oauth.rs` (see "one list")
- display names with capitals. the stream name is the login name (it can change, `ids.md`, but it is still the one word)
- admin pages
