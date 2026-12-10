import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const all = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).map((f) => `src/${f.split(path.sep).join('/')}`).filter((f) => /\.tsx?$/.test(f)).sort();
const PSEUDO = '(?:hover|focus|focus-visible|active|aria-selected|aria-pressed|aria-current|aria-checked|data-\\[[^\\]]+\\]|aria-\\[[^\\]]+\\]|group-hover(?:/[\\w-]+)?)';
const ANY = '(?:[\\w\\[\\]&=\'"-]+:)*';
const HL = new RegExp(`^${ANY}${PSEUDO}:${ANY}(bg-(?!transparent)|border-(?!transparent|0$|[blrtxy]-|[blrtxy]$)|outline(?!-none|-offset|-0|-transparent))`);
const SHAPE = /^(?:[\w-]+:)*rounded(?:-[trbl]{1,2})?-(control|card|panel|avatar|bubble|bubble-outer|bubble-join|emote|cell|\[inherit\])$/;
const HARD = /^(?:(?:hover|focus|focus-visible|active|max-md|md|sm):)*rounded(?:-[trbl]{1,2})?(?:-none|-\[(?!inherit\])[^\]]+\])?$/;

const parsed = new Map();
function parse(f) {
  if (parsed.has(f)) return parsed.get(f);
  const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
  const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, f.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const consts = new Map();
  const imports = new Map();
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, n.initializer);
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text.startsWith('@/') && n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)) {
      const base = 'src/' + n.moduleSpecifier.text.slice(2);
      const file = [base + '.ts', base + '.tsx', base + '/index.ts'].find((c) => all.includes(c));
      if (file) for (const el of n.importClause.namedBindings.elements) imports.set(el.name.text, { file, name: (el.propertyName ?? el.name).text });
    }
    n.forEachChild(collect);
  };
  collect(sf);
  const out = { sf, consts, imports };
  parsed.set(f, out);
  return out;
}

function strings(node, file, seen = new Set()) {
  const out = [];
  const walk = (n, f) => {
    if (!n) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) {
      out.push(n.head.text);
      for (const s of n.templateSpans) {
        walk(s.expression, f);
        out.push(s.literal.text);
      }
    } else if (ts.isIdentifier(n)) {
      const key = `${f}#${n.text}`;
      if (seen.has(key)) return;
      seen.add(key);
      const { consts, imports } = parse(f);
      const c = consts.get(n.text);
      if (c) walk(c, f);
      else if (imports.has(n.text)) {
        const im = imports.get(n.text);
        const target = parse(im.file).consts.get(im.name);
        if (target) walk(target, im.file);
      }
    } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) walk(n.expression, f);
    else if (ts.isCallExpression(n)) {
      if (n.expression.getText() === 'buttonClassName') out.push('rounded-control');
      walk(n.expression, f);
      n.arguments.forEach((a) => walk(a, f));
    } else if (ts.isObjectLiteralExpression(n)) {
      for (const p of n.properties) if (ts.isPropertyAssignment(p)) walk(p.initializer, f);
    } else if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) walk(n.body, f);
    else n.forEachChild((c) => walk(c, f));
  };
  walk(node, file);
  return out.join(' ');
}

export const SQUARE = {
  'src/app/explore/PinSheet.tsx <li> active:bg-backgroundSecondary': 'pin rows are full-bleed bands split by dividers',
  'src/app/explore/ServerRoom.tsx <li> hover:bg-backgroundTertiary': 'pin rows are full-bleed bands split by dividers',
  'src/app/explore/ServerRoom.tsx <button> focus-visible:outline': 'segments of a segmented control, the group carries the shape',
  'src/app/explore/ServerRoom.tsx <button> hover:bg-primaryStroke/20': 'role rows are full-bleed bands split by dividers',
  'src/app/explore/ServerRoom.tsx <span> hover:bg-primaryStroke/20': 'role rows are full-bleed bands split by dividers',
  'src/shared-components/GroupMod.tsx <button> focus-visible:outline': 'segments of a segmented control, the group carries the shape',
  'src/shared-components/user-modal/SecurityTab.tsx <button> focus-visible:outline': 'segments of a pill, the pill carries the shape',
  'src/shared-components/ChatLine.tsx <p> hover:bg-primaryStroke/10': 'chat line hover is a full-width band',
  'src/shared-components/ChatPanel.tsx <button> focus-visible:outline': 'picture mosaic tiles, clipped by their bubble',
  'src/shared-components/ChatPausedBar.tsx <button> focus-visible:bg-backgroundSecondary': 'full-width bar pinned to the chat edge',
  'src/shared-components/ChatSearch.tsx <li> hover:bg-backgroundTertiary': 'result rows are full-bleed bands split by dividers',
  'src/shared-components/BadgedIcon.tsx <span> group-hover:bg-backgroundTertiary': 'badge cutout ring tracks the button surface, not a highlight',
  'src/shared-components/CropDialog.tsx <div> focus-visible:outline-white': 'crop frame is the crop rectangle',
  'src/shared-components/SceneView.tsx <div> hover:outline-primaryBlue': 'scene layer frame shows the real layer bounds',
  'src/shared-components/Friends.tsx <span> group-hover:bg-secondaryStroke': 'one pixel divider line',
  'src/shared-components/user-modal/VoiceTab.tsx <div> data-[open]:bg-increase': 'level meter fill, not a control',
  'src/shared-components/user-modal/VoiceTab.tsx <div> hover:bg-backgroundTertiary': 'camera rows split by dividers inside the rounded list',
  'src/shared-components/live/modules/Sources.tsx <li> hover:bg-backgroundTertiary/60': 'source rows use the left accent bar',
  'src/shared-components/debug/TimingsView.tsx <div> hover:bg-backgroundTertiary': 'debug timing bars'
};

export function keyOf(x) {
  return `${x.at.replace(/:\d+$/, '')} <${x.tag}> ${x.hl[0]}`;
}

export function problems(className, intrinsic = true) {
  const toks = className.split(/\s+/).filter(Boolean);
  const out = [];
  const styled = new Set(toks.filter((t) => /(^|:)outline(-solid|-dashed|-dotted|-double|-none)?$/.test(t)).map((t) => t.replace(/outline(-\w+)?$/, '')));
  const native = toks.filter((t) => /(^|:)outline-(?!none|offset|0$|transparent)[\w/[\]-]+$/.test(t) && !styled.has(t.replace(/outline-[\w/[\]-]+$/, '')) && !(styled.size && !t.includes(':')));
  if (native.length) out.push({ hl: native, hard: ['native outline'] });
  const hl = toks.filter((t) => HL.test(t));
  const shaped = toks.some((t) => SHAPE.test(t));
  const hard = toks.filter((t) => HARD.test(t));
  if (hl.length && (intrinsic ? !shaped || hard.length : hard.length)) out.push({ hl, hard });
  return out;
}

export function audit() {
  const found = [];
  for (const f of all.filter((x) => x.endsWith('.tsx'))) {
    const { sf } = parse(f);
    const visit = (n) => {
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const attr = n.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText() === 'className');
        if (attr?.initializer) {
          const tag = n.tagName.getText();
          const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
          for (const p of problems(strings(attr.initializer, f), /^[a-z]/.test(tag))) found.push({ at: `${f}:${line}`, tag, ...p });
        }
      }
      n.forEachChild(visit);
    };
    visit(sf);
  }
  return found;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const bad = audit().filter((x) => !(keyOf(x) in SQUARE));
  for (const x of bad) console.error(`${x.at} <${x.tag}> ${x.hard.length ? x.hard.join(' ') + ' ' : ''}${x.hl.slice(0, 3).join(' ')}`);
  if (bad.length) {
    console.error('hover, focus and selected highlights follow the shape: use rounded-control, rounded-card, rounded-panel, rounded-avatar or rounded-emote (.cursor/rules/shape-highlights.mdc)');
    process.exit(1);
  }
}
