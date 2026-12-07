import assert from "node:assert/strict";
import { test } from "node:test";

import type { AboutPage } from "../src/infra/about-blocks.ts";
import { finish, finishWord, NOT_SAVED } from "../src/infra/about-finish.ts";

const page = (n: number) => ({ blocks: [], n }) as unknown as AboutPage;

test("the button says publish with unpublished changes and done without", () => {
  assert.equal(finishWord(true), "publish");
  assert.equal(finishWord(false), "done");
});

test("with changes it flushes, then publishes, then closes with the published page", async () => {
  const order: string[] = [];
  const live = page(2);
  const out = await finish({
    flush: async () => {
      order.push("flush");
    },
    changed: () => true,
    publish: async () => {
      order.push("publish");
      return live;
    },
    live: null,
  });
  assert.deepEqual(order, ["flush", "publish"]);
  assert.deepEqual(out, { close: true, live });
});

test("changes picked up by the flush still publish", async () => {
  let changed = false;
  let published = 0;
  const out = await finish({
    flush: async () => {
      changed = true;
    },
    changed: () => changed,
    publish: async () => {
      published += 1;
      return page(3);
    },
    live: null,
  });
  assert.equal(published, 1);
  assert.equal(out.close, true);
});

test("a failed publish keeps the editor open with the reason", async () => {
  const out = await finish({
    flush: async () => {},
    changed: () => true,
    publish: async () => {
      throw new Error("server said no");
    },
    live: null,
  });
  assert.deepEqual(out, {
    close: false,
    status: "not published: server said no",
  });
});

test("a failed publish without a message still says why", async () => {
  const out = await finish({
    flush: async () => {},
    changed: () => true,
    publish: async () => {
      throw "nope";
    },
    live: null,
  });
  assert.deepEqual(out, {
    close: false,
    status: "not published: could not publish",
  });
});

test("without changes it flushes and closes without publishing", async () => {
  const order: string[] = [];
  const prior = page(1);
  const out = await finish({
    flush: async () => {
      order.push("flush");
    },
    changed: () => false,
    publish: async () => {
      order.push("publish");
      return page(9);
    },
    live: prior,
  });
  assert.deepEqual(order, ["flush"]);
  assert.deepEqual(out, { close: true, live: prior });
});

test("a failed draft save never publishes the stale server copy", async () => {
  let published = 0;
  const out = await finish({
    flush: async () => {
      throw new Error(NOT_SAVED);
    },
    changed: () => true,
    publish: async () => {
      published += 1;
      return page(4);
    },
    live: null,
  });
  assert.equal(published, 0);
  assert.deepEqual(out, { close: false, status: NOT_SAVED });
});
