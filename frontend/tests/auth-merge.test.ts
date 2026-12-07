import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  type AuthSteps,
  authenticate,
  intentOf,
  submitLabel,
} from "../src/infra/auth-intent.ts";
import { nameStateOf } from "../src/infra/name-check.ts";

const src = (file: string) =>
  readFileSync(join(import.meta.dirname, "../src", file), "utf8");

interface Account {
  password: string;
}

function site(accounts: Record<string, Account>) {
  const calls: string[] = [];
  let error = "";
  const steps = (
    name: string,
    password: string,
    over: Partial<AuthSteps> = {},
  ): AuthSteps => ({
    free: async () => {
      calls.push(`free ${name}`);
      return !(name in accounts);
    },
    login: async () => {
      calls.push(`login ${name}`);
      const ok = accounts[name]?.password === password;
      error = ok ? "" : "wrong name or password";
      return ok;
    },
    register: async () => {
      calls.push(`register ${name}`);
      if (name in accounts) return "taken";
      accounts[name] = { password };
      return "ok";
    },
    loginAgain: async () => {
      calls.push(`login again ${name}`);
      const ok = accounts[name]?.password === password;
      error = ok ? "" : "wrong name or password";
      return ok;
    },
    passwordOk: password.length >= 8,
    ...over,
  });
  return { calls, steps, error: () => error, accounts };
}

test("the button says what will happen once the name is checked", () => {
  assert.equal(
    submitLabel(
      intentOf(nameStateOf("billy", { name: "billy", free: false }, null)),
    ),
    "log in",
  );
  assert.equal(
    submitLabel(
      intentOf(nameStateOf("nova", { name: "nova", free: true }, null)),
    ),
    "sign up",
  );
  assert.equal(
    submitLabel(intentOf(nameStateOf("nova", null, null))),
    "continue",
  );
  assert.equal(
    submitLabel(
      intentOf(nameStateOf("nova", { name: "nov", free: true }, null)),
    ),
    "continue",
  );
});

test("an existing name with the right password logs in", async () => {
  const s = site({ billy: { password: "right-pass-1!" } });
  const out = await authenticate("login", s.steps("billy", "right-pass-1!"));
  assert.deepEqual(out, { done: true, via: "login" });
  assert.deepEqual(s.calls, ["login billy"]);
});

test("an existing name with a wrong password shows the error and makes nothing", async () => {
  const s = site({ billy: { password: "right-pass-1!" } });
  const out = await authenticate("login", s.steps("billy", "nope-nope-1!"));
  assert.deepEqual(out, { done: false, via: "login" });
  assert.equal(s.error(), "wrong name or password");
  assert.deepEqual(s.calls, ["login billy"]);
});

test("a new name creates the account", async () => {
  const s = site({});
  const out = await authenticate("signup", s.steps("nova", "fresh-pass-1!"));
  assert.deepEqual(out, { done: true, via: "signup" });
  assert.deepEqual(s.calls, ["register nova"]);
  assert.ok("nova" in s.accounts);
});

test("a name taken in the meantime falls back to logging in", async () => {
  const s = site({ nova: { password: "fresh-pass-1!" } });
  const out = await authenticate("signup", s.steps("nova", "fresh-pass-1!"));
  assert.deepEqual(out, { done: true, via: "login", raced: true });
  assert.deepEqual(s.calls, ["register nova", "login again nova"]);
});

test("continue before the check answers asks first, then logs in or signs up", async () => {
  const s = site({ billy: { password: "right-pass-1!" } });
  assert.deepEqual(
    await authenticate(null, s.steps("billy", "right-pass-1!")),
    { done: true, via: "login" },
  );
  assert.deepEqual(await authenticate(null, s.steps("nova", "fresh-pass-1!")), {
    done: true,
    via: "signup",
  });
  assert.deepEqual(s.calls, [
    "free billy",
    "login billy",
    "free nova",
    "register nova",
  ]);
});

test("a new name with a weak password stops before register", async () => {
  const s = site({});
  assert.deepEqual(await authenticate(null, s.steps("nova", "short")), {
    done: false,
    via: "signup",
  });
  assert.deepEqual(s.calls, ["free nova"]);
});

test("one modal: title nodentity, one submit, no log in or sign up switch", () => {
  const form = src("shared-components/AuthForm.tsx");
  const dialog = src("shared-components/AuthDialog.tsx");
  assert.ok(dialog.includes("nodentity"));
  assert.ok(!dialog.includes("'sign up' : 'log in'"));
  assert.ok(!form.includes("auth-switch"));
  assert.equal(form.match(/type="submit"/g)?.length, 1);
  assert.ok(form.includes("submitLabel(intent)"));
  assert.ok(
    form.includes("intent === 'signup' ? passwordChecks(password) : null"),
  );
});

test("oauth starts from the modal for new and existing accounts alike", () => {
  const buttons = src("shared-components/OAuthButtons.tsx");
  assert.ok(buttons.includes("href={oauthStartUrl(p)}"));
  const page = src("app/auth/OAuthPage.tsx");
  assert.ok(page.includes("params.get('done')"));
  assert.ok(page.includes("<PickName />"));
});

test("provider buttons are 40px rows, 44px on a phone, with a 16px mark and 14px words", () => {
  const buttons = src("shared-components/OAuthButtons.tsx");
  for (const c of [
    "flex h-10 ",
    "max-md:h-11",
    "flex-row",
    "gap-2",
    "text-sm",
    "font-semibold",
    "whitespace-nowrap",
    "active:scale-[0.97]",
    "bg-[var(--brand)]",
    "text-[var(--brand-on)]",
  ])
    assert.ok(buttons.includes(c), c);
  assert.ok(buttons.includes("size={16}"));
  assert.ok(!buttons.includes("min-h-16"));
  assert.ok(!buttons.includes("truncate"));
});

test("every way in opens the same modal", () => {
  for (const f of [
    "shared-components/UserPanel.tsx",
    "shared-components/Notifications.tsx",
    "shared-components/ChatPanel.tsx",
    "shared-components/user-modal/SecurityTab.tsx",
    "shared-components/user-modal/GroupsTab.tsx",
    "shared-components/user-modal/StatsTab.tsx",
    "shared-components/user-modal/NotificationsTab.tsx",
    "shared-components/user-modal/ProfileTab.tsx",
    "app/auth/AuthPage.tsx",
  ]) {
    assert.ok(src(f).includes("openAuthDialog("), f);
  }
  assert.ok(
    !src("shared-components/user-modal/SecurityTab.tsx").includes(
      "<OAuthButtons",
    ),
  );
});
