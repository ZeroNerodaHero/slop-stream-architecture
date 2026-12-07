import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MD_MAX, SUB_MAX, TITLE_MAX, capText, htmlToMarkdown, markdownToHtml } from '../src/infra/about-blocks.ts';

const SAMPLES = [
  "### hi i'm wolf\n\nvtuber rigger, late night\n**just chatting** and *cozy*",
  '- be nice\n- no spoilers',
  '1. one\n2. two\n3. three',
  '> quoted\n> more',
  '[my site](https://wolf.example/) and __under__ and ~~gone~~',
  '## big\n\nsmall',
  'snake_case_word and 2 * 3 * 4'
];

test('markdown survives a trip through the editor html', () => {
  for (const md of SAMPLES) {
    const back = htmlToMarkdown(markdownToHtml(md));
    assert.equal(markdownToHtml(back), markdownToHtml(md), md);
    assert.equal(htmlToMarkdown(markdownToHtml(back)), back, md);
  }
});

test('contenteditable html turns into the same markdown', () => {
  assert.equal(htmlToMarkdown('<p>hello <b>bold</b> and <i>it</i></p><p>two</p>'), 'hello **bold** and *it*\n\ntwo');
  assert.equal(htmlToMarkdown('<div>line one<br>line two</div><div><br></div>'), 'line one\nline two');
  assert.equal(htmlToMarkdown('<ul><li>a</li><li><b>b</b></li></ul><p>after</p>'), '- a\n- **b**\n\nafter');
  assert.equal(htmlToMarkdown('<ol><li>x</li><li>y</li></ol>'), '1. x\n2. y');
  assert.equal(htmlToMarkdown('<h3>head</h3>text'), '### head\n\ntext');
  assert.equal(htmlToMarkdown('<p><a href="https://a.example/x">go</a></p>'), '[go](https://a.example/x)');
  assert.equal(htmlToMarkdown('plain&nbsp;words &amp; more\u200b'), 'plain words & more');
});

test('pasted html keeps only the allowed formatting', () => {
  const md = htmlToMarkdown(
    '<meta charset="utf-8"><style>p{color:red}</style><span style="font-size:40px">big</span> <font color="red">red</font> <a href="javascript:alert(1)">bad</a><script>x()</script><img src="x.png">'
  );
  assert.equal(md, 'big red bad');
  assert.ok(!markdownToHtml(md).includes('<a'));
});

test('caps trim pasted text and drop line breaks', () => {
  assert.equal(capText('a'.repeat(100), TITLE_MAX).length, TITLE_MAX);
  assert.equal(capText('one\ntwo', SUB_MAX), 'one two');
  assert.equal(capText('🙂'.repeat(90), TITLE_MAX), '🙂'.repeat(TITLE_MAX));
  assert.ok(MD_MAX >= 10_000);
});
