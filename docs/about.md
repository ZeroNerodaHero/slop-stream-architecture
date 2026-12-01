# about

built: a tab under the player, `about`, beside `calendar` (`calendar.md`) and `socials` (`socials.md`). the one-line status (`bio`) sits under the name; the tab itself is a page of the person's own, the way a myspace or a neocities page was theirs: blocks on a 12-column grid, each one a kind with a width and a few checked looks. no scripts and no css of their own, by construction: there is no block that takes either. a name that has saved nothing shows `<name> hasn't made a page yet.`, the fake streams included: they load their page from the api like everyone else.

the code: `api/src/about_blocks.rs` and `api/src/about_md.rs` (the block page), `api/src/about_page.rs` (the files, the cleaning), the `about_draft` and `about_live` jsonb columns on `streamers`, `api/src/profile.rs` (`put_about`), `frontend/src/infra/about.ts`, `frontend/src/shared-components/About.tsx` (the tab and, on your own page, the editor), `frontend/src/app/watch/WatchPage.tsx`, `test/about.js`.

## about me

the column is not drawn by the tab any more (the tab is the page of blocks), but it is still written and read:

- **one column**, `about text NOT NULL DEFAULT ''` on `streamers` (`schema.sql`), beside `bio` and `offline_note`. replaced whole through the bio's gate (`may_write`: a free name is anyone's, a claimed name its login's, a `dummy-` name the dummy box's) and the bio's upsert, so a name nobody saved anything for gets its row here too.
- **`PUT /api/streamers/:name/about[?password=]`**, body `{ about }` → `{ name, about }` as kept: a chat line's cleaning (`clean_text`: no control or invisible characters, no zalgo, two newlines in a row at most), trimmed, 2000 characters at most, cut not refused (it is prose, like the status and the offline line). empty clears it. `bad json body` for a body of another shape, the two 403s of the gate.
- **on the reads.** `GET /api/streamers/:name` and the watch grant (`POST /api/streams/:name/watch`) both carry `about`. no page draws it or writes it today; `test/about.js` writes and reads it through the api.

## the block page

the tab is a 12-column grid of blocks, kept in two jsonb columns on `streamers` (`api/schema.sql`): `about_draft`, what the owner is editing, and `about_live`, what everyone else sees. each is `{ v: 2, blocks: [...] }`, an ordered list: the grid fills left to right in that order and wraps. nothing published is an empty page; no draft is the live page. the code is `api/src/about_blocks.rs` (the document, the files), `api/src/about_md.rs` (markdown), `frontend/src/infra/about-blocks.ts`, `frontend/src/shared-components/About.tsx` (the viewer) and `frontend/src/shared-components/about/` (the builder).

- **a block** is `{ id, kind, span, phone, fill, accent, font, align, href, title, sub, md, file, bg, label, link, socials, items }`. `kind` is one of `heading`, `text`, `panel`, `image`, `gallery`, `buttons`, `socials`, `schedule`, `clip`, `sound`, `stats`, `quote`, `divider`. `span` is 3 to 12 columns, `phone` is `full`, `half` or `hide`, `fill` is `none`, `card`, `accent` or `image` (`bg` names the picture), `accent` a `#rrggbb`, `font` one of `geist`, `mono`, `serif`, `display`, `align` `left`, `center` or `right`. the api keeps only the fields a kind uses and drops the rest:
  - `heading`: `title`, `sub`, `href`. `text`: `md`, `href`. `panel`: `title`, a picture (`file`) linked by `href`, `md`, a button (`label`, `link`). `image`: `file`, a caption (`title`), `href`. `gallery`: up to 12 `items` of `{ file, label, href }`. `buttons`: up to 12 `items` of `{ label, href }`. `socials`: the name's socials (`socials.md`). `schedule`: `title`, the days the calendar has streams on (`calendar.md`), a note (`md`). `clip` and `sound`: `title`, `file`. `stats`: followers, streams and joined, and the socials under them with `socials: true`. `quote`: `md`, who said it (`sub`). `divider`: a line, with an optional word (`title`).
- **limits**: 60 blocks (`BLOCKS_MAX`), a title 80 characters, a sub line 160, a label 40, markdown 10 000, 12 items. a link is http or https (`not a link. it needs to be an http or https address`), a file must be this name's and of the kind the field wants (`no such file`, `that file is a different kind`), an unknown kind is `bad kind. one of …`, two blocks with one id `a block is on the page twice`. ids are `a-z 0-9 -`, 16 at most; a missing or bad id gets a new one.
- **markdown** is turned into html on the server, every time a page is read: `#` and `##` are `h2`, `###` and deeper `h3`, `- ` `* ` `+ ` and `1. ` lists, `> ` quotes, `**strong**`, `*em*` or `_em_`, `__underline__`, `~~strike~~`, `[words](https://…)` and bare `https://` addresses as links, a backslash before a mark keeps it. everything else is text, escaped, and the result goes through `sanitize_html` (the tags below), so no markup the writer types survives. each block comes back with its `html` beside its `md`.
- **routes**:
  - `GET /api/streamers/:name/about-blocks` (public, cached 30 s at the edge): the live page, with `followers`, `streams`, `joined`, `avatar` and `socials` for the heading, stats and socials blocks. `streams` counts the sessions the calendar shows: the account's own for a name with an account, the name's for one without.
  - `GET /api/streamers/:name/about-blocks/draft[?password=]`: the draft, for the owner, with `changed` (the draft is not what is live).
  - `PUT /api/streamers/:name/about-blocks[?password=]` with `{ blocks }`: keeps the draft. viewers see nothing new.
  - `POST /api/streamers/:name/about-blocks/publish[?password=]`: the draft becomes the live page and the draft column is cleared.
  - writes go through the bio's gate (`may_write`) and the about page's lock.
- **files** are the about files below: the same upload route, the same sniffing, the same caps (a picture 2 MB, a clip 12 MB, a track 8 MB) and the same image moderation. a name has 60 of them at most. a file is kept while the draft or the live page names it; one that none of them names and is over an hour old is deleted on the next save or publish.

## the files

- **routes**: `PUT /api/streamers/:name/about-file?type=image|video|sound[&password=]` for one picture, clip or track → `{ id, type, src }`, and `GET /api/streamers/:name/about-file/:id` for its bytes (`public, max-age=31536000, immutable`, `nosniff`). the upload goes through the bio's gate (`may_write`). the bytes are at `about/<id of the row>/<file id>.<ext>` in the bucket.
- **the kind** is sniffed from the bytes, not trusted from the name: png, jpeg, gif, webp pictures; mp4 and webm clips; mp3 and m4a sound. caps: a picture 2 MB, a clip 12 MB, a track 8 MB, 60 files a name (`60 files at most. remove one first`). every picture goes through image moderation (`image-moderation.md`); with moderation on, an animated picture and any clip are refused (422).
- **the cleaning** (`sanitize_html` in `about_page.rs`), what the rendered markdown goes through: only a fragment of the tags a line needs, `p`, `br`, `b`, `strong`, `i`, `em`, `u`, `s`, `a`, `ul`, `ol`, `li`, `h2`, `h3`, `blockquote`. a `div` becomes a `p`. a link is http or https or it is not a link. `script`, `style`, `iframe`, `svg`, `form` and the rest are dropped with what is inside them. cut at 10 000 characters (`TEXT_MAX`).

## not this

- **html as a document.** a text block is a fragment: the tags above, nothing that loads or runs.
- **iframes, embeds, oembed.** a youtube or spotify embed is somebody else's page inside ours, with its own scripts and cookies. a clip block takes a file of their own instead.
- **pictures from anywhere.** a hotlinked picture is a request from every viewer to a host the author chose: an address log. a page's media is its own uploads.
- **css of their own.** an earlier version of this tab took a stylesheet per page and scoped it; blocks with checked look fields replaced it, and there is no css field in the document now.
