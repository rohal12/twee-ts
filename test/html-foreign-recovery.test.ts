import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'parse5';
import { compile, lint } from '../src/index.js';
import { decompileHTML } from '../src/html-parser.js';
import { analyzeTemplate, htmlText, parseHtml } from '../src/html-structure.js';
import { launchChromium } from './helpers/chromium.js';
import { FOREIGN_TABLE_RECOVERY } from './helpers/foreign-table-recovery.js';
import { allNodes } from './helpers/html-oracle.js';

const browser = await launchChromium();
afterAll(async () => {
  await browser?.close();
});

const story = (text: string) => [
  {
    filename: 'story.tw',
    content: ':: StoryTitle\nProbe\n:: StoryData\n{"ifid":"D674C58C-DEFA-4F70-B7A2-27742230C0FC"}\n:: Start\n' + text,
  },
];

describe('foreign table-cell recovery (#613)', () => {
  it.each(FOREIGN_TABLE_RECOVERY)('preserves trailing text and its source location after %s', (prefix) => {
    const source = prefix + 'Hello.';
    const document = parseHtml(source);
    const text = allNodes(document).find((node) => 'value' in node && node.value === 'Hello.');
    expect(text?.sourceCodeLocation).toMatchObject({ startOffset: prefix.length, endOffset: source.length });
    expect(serialize(parseHtml(source, false))).toBe(serialize(document));
    expect(htmlText(source)).toBe('Hello.');
  });

  it.each(FOREIGN_TABLE_RECOVERY)('compiles and lints passage statistics after %s', async (prefix) => {
    const text = `<html>${prefix}Hello.</html>`;
    const sources = story(text);
    const compiled = await compile({ sources, outputMode: 'json', wordCountMethod: 'whitespace' });
    const linted = await lint({ sources, wordCountMethod: 'whitespace' });
    expect(compiled.stats.words).toBe(1);
    expect(linted.stats.words).toBe(1);
    expect(compiled.diagnostics).toEqual([]);
    expect(linted.diagnostics).toEqual([]);
    expect(compiled.story.passages.find((passage) => passage.name === 'Start')?.text).toBe(text);
  });

  it.each(FOREIGN_TABLE_RECOVERY)(
    'compiles a format template containing %s with default statistics',
    async (prefix) => {
      const root = mkdtempSync(join(tmpdir(), 'twee-foreign-recovery-'));
      try {
        mkdirSync(join(root, 'Probe'));
        const source =
          '<!doctype html><html><head><title>{{STORY_NAME}}</title></head><body>' +
          prefix +
          '{{STORY_DATA}}</body></html>';
        writeFileSync(
          join(root, 'Probe', 'format.js'),
          `window.storyFormat(${JSON.stringify({ name: 'Probe', version: '1.0.0', source })});`,
        );
        const result = await compile({
          sources: story('Hello.'),
          formatId: 'Probe',
          formatPaths: [root],
          noRemote: true,
          useTweegoPath: false,
        });
        expect(result.diagnostics).toEqual([]);
        expect(result.output).toContain(prefix);
        const recovered = decompileHTML(result.output);
        expect(recovered.diagnostics).toEqual([]);
        expect(recovered.story.passages.find((passage) => passage.name === 'Start')?.text).toBe('Hello.');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe.runIf(browser !== undefined || process.env['CI'] !== undefined)(
  'foreign recovery compared with Chromium',
  () => {
    it('recovers all insertion-mode tag names across SVG and MathML integration points', async () => {
      if (browser === undefined) throw new Error('No Chromium oracle.');
      const page = await browser.newPage();
      // The same local names in another namespace must not select an HTML insertion mode, or stop the
      // select ancestor scan. Include template, which used to hide the enclosing HTML table from that scan.
      const tags = [
        'td',
        'th',
        'tr',
        'tbody',
        'thead',
        'tfoot',
        'caption',
        'colgroup',
        'select',
        'template',
        'frameset',
        'table',
        'body',
        'html',
        'head',
      ];
      const contexts = [
        ['math', '<annotation-xml encoding="text/html">'],
        ['math', '<annotation-xml encoding="application/xhtml+xml">'],
        ['math', '<mtext>'],
        ['svg', '<foreignObject>'],
        ['svg', '<desc>'],
        ['svg', '<title>'],
      ] as const;
      const prefixes = [
        ...FOREIGN_TABLE_RECOVERY,
        ...contexts.flatMap(([namespace, integration]) =>
          tags.map((tag) => `<table><${namespace}><${tag}>${integration}<select></table>`),
        ),
      ];
      try {
        for (const prefix of prefixes) {
          const source = `<!doctype html><html><head></head><body>${prefix}Hello.</body></html>`;
          await page.setContent(source);
          const expected = await page.content();
          expect(serialize(parseHtml(source)), source).toBe(expected);
          expect(serialize(parseHtml(source, false)), source).toBe(expected);
          expect(serialize(analyzeTemplate(source, []).doc), source).toBe(expected);
        }
      } finally {
        await page.close();
      }
    });
  },
);
