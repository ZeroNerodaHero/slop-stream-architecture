import type { NameState } from "./name-check.ts";

export type AuthIntent = "login" | "signup" | null;

export function intentOf(state: NameState): AuthIntent {
  if (state === "taken") return "login";
  if (state === "free") return "signup";
  return null;
}

export function submitLabel(intent: AuthIntent): string {
  if (intent === "login") return "log in";
  if (intent === "signup") return "sign up";
  return "continue";
}

export interface AuthSteps {
  free: () => Promise<boolean>;
  login: () => Promise<boolean>;
  register: () => Promise<"ok" | "taken" | "failed">;
  loginAgain: () => Promise<boolean>;
  passwordOk: boolean;
}

export type AuthOutcome = {
  done: boolean;
  via: "login" | "signup";
  raced?: boolean;
};

export async function authenticate(
  intent: AuthIntent,
  steps: AuthSteps,
): Promise<AuthOutcome> {
  const via = intent ?? ((await steps.free()) ? "signup" : "login");
  if (via === "login") return { done: await steps.login(), via };
  if (!steps.passwordOk) return { done: false, via };
  const made = await steps.register();
  if (made === "ok") return { done: true, via };
  if (made === "failed") return { done: false, via };
  return { done: await steps.loginAgain(), via: "login", raced: true };
}
