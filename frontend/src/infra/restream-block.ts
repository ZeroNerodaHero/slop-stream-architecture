export function restreamBlock(
  relay: boolean,
  direct: boolean,
  app: boolean,
  directOn: boolean,
): string | null {
  if (relay) return null;
  if (direct && app && directOn) return null;
  if (direct && app)
    return "sending off. turn it on in settings, advanced";
  if (direct)
    return "sending needs the desktop app";
  return "not set up yet. only slop gets it";
}
