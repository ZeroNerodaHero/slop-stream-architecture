# emotes

how a group's custom emotes are stored, offered, sent and drawn. the long form of each route is in `chat.md` ("emotes").

## before this change (main at 7cda253a)

1. **storage.** one row per emote in `group_emotes` (migration `0011-group-emotes.sql`; `sha256` and `uploader_ip` from `0013-media-context.sql`): id, group, name, the bucket key, who uploaded it. the picture is a 128x128 webp the api draws itself, kept in s3 at `emotes/<group>/<id>.webp` (`api/src/emotes.rs:195` `key_of`, `:359` `s3::put`) and served by id from `GET /api/emotes/:id` (`emotes.rs:473`).
2. **the login's list.** `GET /api/emotes/mine` joined `group_emotes` to `memberships`, so it returned the emotes of every group the login was in (old `emotes.rs:435-446`). the frontend loads it once per login (`frontend/src/infra/emotes.ts:122` `loadMyEmotes`) and the picker (`AttachMenu.tsx`), the `:` autocomplete (`EmoteComplete.tsx`) and the reaction picker (`Reactions.tsx`) all build from it.
3. **sending.** the composer writes each `:name:` from that list as the token `<:name:id>` (`infra/emote-text.ts` `encodeEmotesBy`, `emotes.ts:162`). the api finds tokens (`emotes.rs` `tokens`) and settles them when a line is sent: stream chat and group channels in `chat.rs:1629`, direct messages in `dms.rs:459`, both through `emotes::settle` (`emotes.rs:115`).
4. **the server rule.** `settle` kept a token when `usable_of` found the sender was a member of the emote's group (old `emotes.rs:147-157`). nothing looked at where the line was going, so a member of `kart` could send `kart` emotes in `miata`'s channel, in any stream's chat and in a dm. reactions used the same rule (`reactions.rs:54`).
5. **drawing.** a line keeps the id, so drawing never needs the sender. `LinkedText.tsx:74` asks `GET /api/emotes?ids=` (`emotes.rs:464`, public, cached 60s) for the name and group of each id and draws `Emote.tsx`. that is why any viewer sees any group's emote, and why old lines keep rendering. the tooltip only said `:name:` and `from <group>`.

so "shared across groups and allowed in dms" came from the membership rule: any group you are in, anywhere, no check of the room.

## now

- **one group's emotes.** a login uses the emotes of its primary group only: the group on its badge, the one it picked, else the first it joined, never an adult group (`groups.rs:60` `BADGE_GROUP`, the same query the badge uses at `groups.rs:77`). no group means no custom emotes.
- **server.** `usable_of` (`emotes.rs:147`) only keeps tokens from that group, so `settle` writes any other group's token back as plain `:name:` in stream chat, group channels and dms. reactions follow the same rule. `GET /api/emotes/mine` (`emotes.rs:451`) returns only that group's emotes plus `group` (the primary group's name, or null).
- **client.** the picker, the autocomplete and the reaction picker read the trimmed list. `myEmoteGroupAtom` (`emotes.ts:119`) holds the group. changing the primary group, joining or leaving reloads the list without a page reload (`groups-atoms.ts:168`). with nothing to show, the picker's emotes view says `set a primary group to use emotes` or `your primary group has no emotes` (`emote-text.ts:35`, `AttachMenu.tsx:327`).
- **hover card.** `GET /api/emotes?ids=` and `/mine` now carry `by` and `badge` (the group's badge) per emote (`emotes.rs:439` `described`). `EmoteCard.tsx` is billy's pick, the accent strip: a 4px strip in the group colour, the emote at 48px, `:name:`, and the group's mark and title in the group's ink (the colour mixed 75% with black on a light theme, 80% with white on a dark one, the text colour when that does not reach 4.5:1, `group-ink.ts` `emoteGroupInk`). colour and icon come from the groups the page knows (`groupColorsAtom`, `groupIconsAtom`), else the lookup's badge, else a letter mark. on a rendered emote (chat, dm, group channel, jumbo lines) it is a `beside` tooltip placed above (`at="top"`; `beside` keeps the chat-side placement when no `at` is given), so the pointer can reach the group link to `/groups/<group>`. on a phone a tap opens it as a popover at the bottom of the screen (64px emote, a 44px group row), closed by a tap outside or escape. the picker cells and the autocomplete's group label show the same card without the link.
- **old lines.** nothing is stored again and there is no migration. a line holds the emote id and the lookup goes by id, so a line from before still draws another group's emote and its card names that group. a deleted emote still goes plain.

## tests

- `api/src/emotes.rs:597` `only_the_primary_group_s_emotes_settle` (needs `TEST_DATABASE_URL`, `cargo test emotes -- --ignored`): a member of two groups only settles the primary group's tokens, a switch flips that, no group settles nothing, and the lookup carries the badge and `by`.
- `frontend/tests/emote-card.test.ts`: the card's words, the link, an old line from another group, the group ink and its fallback, and the empty-picker copy.
