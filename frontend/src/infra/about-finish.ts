import type { AboutPage } from "./about-blocks.ts";

export type FinishWord = "publish" | "done";

export const NOT_SAVED = "not saved";

export type Finished =
  { close: true; live: AboutPage | null } | { close: false; status: string };

export type FinishSteps = {
  flush: () => Promise<void>;
  changed: () => boolean;
  publish: () => Promise<AboutPage>;
  live: AboutPage | null;
};

export function finishWord(changed: boolean): FinishWord {
  return changed ? "publish" : "done";
}

export function notPublished(err: unknown): string {
  return `not published: ${err instanceof Error && err.message ? err.message : "could not publish"}`;
}

export async function finish(steps: FinishSteps): Promise<Finished> {
  try {
    await steps.flush();
  } catch {
    return { close: false, status: NOT_SAVED };
  }
  if (!steps.changed()) return { close: true, live: steps.live };
  try {
    return { close: true, live: await steps.publish() };
  } catch (err: unknown) {
    return { close: false, status: notPublished(err) };
  }
}
