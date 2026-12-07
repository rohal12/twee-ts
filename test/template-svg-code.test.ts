/** Foreign code needs both HTML/SVG decoding and language-specific escaping (#617). */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compile } from '../src/compiler.js';
import { fillFormatTemplate } from '../src/template.js';
import type { Placeholder } from '../src/template.js';
import { htmlEscape } from '../src/escape.js';
import { launchChromium } from './helpers/chromium.js';

const VALUES = [
  '',
  'Title',
  'A"B\\C',
  "O'Brien",
  'line\nbreak',
  '&quot;&#34;',
  '</script></style>',
  ']]><script>globalThis.injected=1</script>',
  '";globalThis.injected=1;//',
];
const CONTENTS = [
  '"{{X}}"',
  '"{{X}}{{X}}"',
  '<![CDATA["{{X}}"]]>',
  '"a<![CDATA[{{X}}]]>{{X}}"',
  '"&quot;{{X}}&quot;"',
  '<!-- comment -->"{{X}}"',
];

describe('SVG code placeholders report unsupported nested languages (#617)', () => {
  it.each(['script', 'style'])('diagnoses every %s substitution, including CDATA', (element) => {
    for (const content of CONTENTS) {
      for (const value of VALUES) {
        const template = `<svg><${element}>${content}</${element}></svg>`;
        const result = fillFormatTemplate({
          template,
          owner: 'SVG format',
          placeholders: [{ token: '{{X}}', occurrences: 'all', value: { kind: 'text', text: value } }],
        });
        expect(result.diagnostics).toEqual(
          Array.from(content.matchAll(/\{\{X\}\}/g), (): unknown =>
            expect.objectContaining({ level: 'warning', message: expect.stringContaining(`SVG "${element}"`) }),
          ),
        );
        expect(result.diagnostics.every((d) => d.message.includes('cannot escape'))).toBe(true);
        expect(result.output).toBe(template.replaceAll('{{X}}', htmlEscape(value)));
      }
    }
  });

  it.each(['script', 'style'])('diagnoses a whole quoted Twine 1 %s placeholder', (element) => {
    for (const content of ['"X"', '<![CDATA["X"]]>']) {
      const result = fillFormatTemplate({
        template: `<svg><${element}>${content}</${element}></svg>`,
        owner: 'Twine 1 SVG format',
        placeholders: [{ token: '"X"', occurrences: 'first', value: { kind: 'quoted', text: 'A"B\\C' } }],
      });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ level: 'warning', message: expect.stringContaining(`SVG "${element}"`) }),
      ]);
    }
  });

  it.each(['script', 'style'])('skips unsupported first-only sites in %s in favor of supported ones', (element) => {
    const placeholder: Placeholder = { token: '"X"', occurrences: 'first', value: { kind: 'quoted', text: 'Start' } };
    const result = fillFormatTemplate({
      template: `<svg><${element}>"X"</${element}></svg><script>globalThis.start="X"</script>`,
      owner: 'Twine 1 SVG format',
      placeholders: [placeholder],
    });
    expect(result.output).toBe(`<svg><${element}>"X"</${element}></svg><script>globalThis.start="Start"</script>`);
    expect(result.diagnostics).toEqual([]);
  });

  it.each(['script', 'style'])('preserves the first live story-data insertion in SVG %s text', (element) => {
    const result = fillFormatTemplate({
      template: `<svg><${element}>"STORY"</${element}></svg><div id="storeArea">"STORY"</div>`,
      owner: 'Twine 1 SVG format',
      placeholders: [
        {
          token: '"STORY"',
          occurrences: 'first',
          value: { kind: 'markup', html: '<div tiddler="Start">Hello</div>', probe: '<div tiddler=""></div>' },
        },
      ],
    });
    expect(result.output).toBe(
      `<svg><${element}><div tiddler="Start">Hello</div></${element}></svg><div id="storeArea">"STORY"</div>`,
    );
    expect(result.diagnostics).toEqual([]);
  });

  it.each(['script', 'style'])('keeps story-data elements out of SVG %s CDATA', (element) => {
    const result = fillFormatTemplate({
      template: `<svg><${element}><![CDATA["STORY"]]></${element}></svg><div id="storeArea">"STORY"</div>`,
      owner: 'Twine 1 SVG format',
      placeholders: [
        {
          token: '"STORY"',
          occurrences: 'first',
          value: { kind: 'markup', html: '<div tiddler="Start">Hello</div>', probe: '<div tiddler=""></div>' },
        },
      ],
    });
    expect(result.output).toBe(
      `<svg><${element}><![CDATA["STORY"]]></${element}></svg><div id="storeArea"><div tiddler="Start">Hello</div></div>`,
    );
    expect(result.diagnostics).toEqual([]);
  });

  it.each([
    '<svg><text>{{X}}</text><title>{{X}}</title><desc>{{X}}</desc></svg>',
    '<svg><foreignObject><script>globalThis.title="{{X}}"</script><style>a{content:"{{X}}"}</style></foreignObject></svg>',
    '<svg><desc><script>globalThis.title="{{X}}"</script></desc></svg>',
    '<script>globalThis.title="{{X}}"</script><style>a{content:"{{X}}"}</style>',
  ])('keeps ordinary SVG text and HTML language contexts supported: %s', (template) => {
    const result = fillFormatTemplate({
      template,
      owner: 'Supported format',
      placeholders: [{ token: '{{X}}', occurrences: 'all', value: { kind: 'text', text: 'A"B\\C' } }],
    });
    expect(result.diagnostics).toEqual([]);
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'twee-svg-code-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function build(version: 1 | 2, element: 'script' | 'style', cdata: boolean, value: string) {
  const literal = version === 1 ? '"START_AT"' : '"{{STORY_NAME}}"';
  const source = element === 'script' ? `globalThis.titleValue=${literal};` : `#probe::after {content:${literal}}`;
  const text = cdata ? `<![CDATA[${source}]]>` : source;
  const template =
    '<html><head></head><body>' +
    `<svg><${element}>${text}</${element}></svg><div id="probe"></div>` +
    (version === 1 ? '<div id="storeArea">"STORY"</div>' : '{{STORY_DATA}}') +
    '</body></html>';
  mkdirSync(join(dir, 'probe'), { recursive: true });
  writeFileSync(
    join(dir, 'probe', version === 1 ? 'header.html' : 'format.js'),
    version === 1 ? template : `storyFormat(${JSON.stringify({ name: 'Probe', version: '1.0.0', source: template })});`,
  );
  return compile({
    sources: [
      {
        filename: 's.tw',
        content:
          `:: StoryTitle\n${value}\n:: StoryData\n` +
          '{"ifid":"12345678-1234-4234-8234-123456789ABC"}\n:: Start\nHello\n' +
          `:: ${value.replaceAll('\\', '\\\\')}\nWorld`,
      },
    ],
    startPassage: value,
    formatPaths: [dir],
    formatId: 'probe',
    noRemote: true,
    useTweegoPath: false,
  });
}

describe.each([1, 2] as const)('public compile with Twine %i SVG code', (version) => {
  it.each((['script', 'style'] as const).flatMap((element) => [false, true].map((cdata) => ({ element, cdata }))))(
    'reports the unsupported $element substitution with CDATA=$cdata',
    async ({ element, cdata }) => {
      const result = await build(version, element, cdata, 'A"B\\C');
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ level: 'warning', message: expect.stringContaining(`SVG "${element}"`) }),
      ]);
      expect(result.diagnostics[0]?.message).toContain(version === 1 ? '"START_AT"' : '{{STORY_NAME}}');
    },
  );
});

const browser = await launchChromium();
afterAll(async () => browser?.close());

describe.runIf(browser !== undefined || process.env['CI'] !== undefined)('SVG code diagnostics in Chromium', () => {
  it('warns when an ordinary title breaks SVG JavaScript and CSS strings', async () => {
    if (browser === undefined) throw new Error('No Chromium could be launched: set CHROME_PATH.');
    const script = await build(2, 'script', false, 'A"B\\C');
    const style = await build(2, 'style', false, 'A"B\\C');
    expect(script.diagnostics).toEqual([
      expect.objectContaining({ level: 'warning', message: expect.stringContaining('SVG "script"') }),
    ]);
    expect(style.diagnostics).toEqual([
      expect.objectContaining({ level: 'warning', message: expect.stringContaining('SVG "style"') }),
    ]);
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.setContent(script.output);
      expect(errors).toEqual([expect.stringMatching(/Invalid|Unexpected|SyntaxError/i)]);
      expect(await page.evaluate('globalThis.titleValue')).toBeUndefined();
      await page.setContent(style.output);
      expect(await page.evaluate('getComputedStyle(document.querySelector("#probe"), "::after").content')).toBe('none');
    } finally {
      await page.close();
    }
  });

  it.each([
    { version: 1, value: '&quot;;globalThis.injected=1;//' },
    { version: 2, value: '";globalThis.injected=1;//' },
  ] as const)(
    'reports the Twine $version context that decodes a value into an executable statement',
    async ({ version, value }) => {
      if (browser === undefined) throw new Error('No Chromium could be launched: set CHROME_PATH.');
      const result = await build(version, 'script', false, value);
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ level: 'warning', message: expect.stringContaining('SVG "script"') }),
      ]);
      const page = await browser.newPage();
      try {
        // Compatibility fallback is deliberately unsafe; the warning must never be lost on this path.
        await page.setContent(result.output);
        expect(await page.evaluate('globalThis.injected')).toBe(1);
      } finally {
        await page.close();
      }
    },
  );

  it('keeps supported SVG text and HTML script/style values intact without executing injected code', async () => {
    if (browser === undefined) throw new Error('No Chromium could be launched: set CHROME_PATH.');
    const value = '";globalThis.injected=1;//\\&';
    const result = fillFormatTemplate({
      template:
        '<svg><text id="text">{{X}}</text></svg>' +
        '<script>globalThis.titleValue="{{X}}"</script><style>#probe::after{content:"{{X}}"}</style><div id="probe"></div>',
      owner: 'Supported format',
      placeholders: [{ token: '{{X}}', occurrences: 'all', value: { kind: 'text', text: value } }],
    });
    expect(result.diagnostics).toEqual([]);
    const page = await browser.newPage();
    try {
      await page.setContent(result.output);
      expect(await page.evaluate('globalThis.injected')).toBeUndefined();
      expect(await page.evaluate('globalThis.titleValue')).toBe(htmlEscape(value));
      expect(await page.locator('#text').textContent()).toBe(value);
      expect(await page.evaluate('getComputedStyle(document.querySelector("#probe"), "::after").content')).toBe(
        JSON.stringify(value),
      );
    } finally {
      await page.close();
    }
  });
});
