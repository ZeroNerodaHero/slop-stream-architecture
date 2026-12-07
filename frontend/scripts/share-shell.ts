export const SHELL_TITLE = '<title>nodentity</title>';
export const SHARE_HEAD = '[[og httpInclude (print "/api/og/head" .OriginalReq.URL.EscapedPath)]]';

export const shareShell = (html: string): string => {
  if (html.split(SHELL_TITLE).length !== 2) throw new Error(`index.html needs exactly one ${SHELL_TITLE}`);
  if (html.includes('[[og')) throw new Error('index.html already has [[og');
  return html.replace(SHELL_TITLE, SHARE_HEAD);
};
