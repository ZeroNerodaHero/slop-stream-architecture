import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ackOf,
  handbackOf,
  HANDBACK_FRESH_MS,
  landingOf,
  markFresh,
  wordsOf,
} from "../src/infra/destination-handback.ts";

test("only the studio page with a connect result is a landing", () => {
  assert.deepEqual(landingOf("/live", "?destination=youtube"), {
    ok: "youtube",
    error: null,
  });
  assert.deepEqual(landingOf("/live", "?destination_error=nope&x=1"), {
    ok: null,
    error: "nope",
  });
  assert.equal(landingOf("/live", "?x=1"), null);
  assert.equal(landingOf("/watch", "?destination=youtube"), null);
});

test("the words match what the studio shows after a redirect", () => {
  assert.equal(wordsOf({ ok: "kick", error: null }), "kick connected");
  assert.equal(wordsOf({ ok: null, error: "youtube said no" }), "youtube said no");
  assert.equal(
    wordsOf({ ok: "youtube", error: "youtube connected, but x" }),
    "youtube connected, but x",
  );
});

test("a connect mark only counts while it is fresh", () => {
  const now = 1_000_000_000;
  assert.equal(markFresh(String(now - 1000), now), true);
  assert.equal(markFresh(String(now - HANDBACK_FRESH_MS), now), false);
  assert.equal(markFresh(String(now + 1000), now), false);
  assert.equal(markFresh("junk", now), false);
  assert.equal(markFresh(null, now), false);
});

test("handback messages are checked before they are trusted", () => {
  assert.deepEqual(
    handbackOf({ kind: "result", id: "a", ok: "youtube", error: null }),
    { kind: "result", id: "a", ok: "youtube", error: null },
  );
  assert.equal(handbackOf({ kind: "result", id: "a", ok: null, error: null }), null);
  assert.equal(handbackOf({ kind: "result", id: "", ok: "x", error: null }), null);
  assert.equal(handbackOf({ kind: "result", id: "a", ok: 3, error: null }), null);
  assert.equal(handbackOf("youtube"), null);
  assert.equal(ackOf({ kind: "ack", id: "a" }, "a"), true);
  assert.equal(ackOf({ kind: "ack", id: "b" }, "a"), false);
  assert.equal(ackOf(null, "a"), false);
});
