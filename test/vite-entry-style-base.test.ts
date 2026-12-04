import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { checkEntryStyleBase } from '../src/plugins/vite-entry.js';

const entry = (style: string) => ({ style, script: '', files: new Set<string>(), assets: new Map<string, string>() });
const html = (href: string) => `<html><head><base href="${href}"></head><body></body></html>`;

/** Count the strings handed to native URL parsing, independent of machine speed. */
function validationWork(href: string, style: string): number {
  const NativeURL = URL;
  let work = 0;
  class MeasuredURL extends NativeURL {
    constructor(input: string | URL, base?: string | URL) {
      work += String(input).length + (base === undefined ? 0 : String(base).length);
      super(input, base);
    }

    static override parse(input: string, base?: string | URL): URL | null {
      work += input.length + (base === undefined ? 0 : String(base).length);
      return NativeURL.parse(input, base);
    }
  }
  vi.stubGlobal('URL', MeasuredURL);
  try {
    checkEntryStyleBase(html(href), entry(style));
    return work;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe('bounded stylesheet/base validation (#611)', () => {
  it.each(['segments', 'single segment'] as const)('bounds aggregate work with a long base: %s', (shape) => {
    const measure = (baseSize: number, urls: number, absolute = false): number =>
      validationWork(
        `/${(shape === 'segments' ? 'a/' : 'a').repeat(baseSize)}`,
        Array.from(
          { length: urls },
          (_, i) => `a{background:url(${absolute ? 'https://cdn.invalid' : ''}/a${i}.png)}`,
        ).join(''),
      );
    const small = measure(100, 100);
    expect(measure(400, 400)).toBeLessThan(small * 6);
    expect(measure(400, 100)).toBeLessThan(small * 6);
    expect(measure(100, 400)).toBeLessThan(small * 6);
    expect(measure(400, 400, true)).toBeLessThan(128 * 30_000);
  });

  it('bounds repeated full-path resolution with a diagnostic', () => {
    expect(() => {
      checkEntryStyleBase(
        html(`?${'a/'.repeat(2_000)}`),
        entry(Array.from({ length: 1_000 }, (_, i) => `a{background:url(a${i}.png)}`).join('')),
      );
    }).toThrow(/document base validation exceeds its work limit.*full deployment URLs/);
  });

  it('matches native resolution across URL forms and base schemes', () => {
    const reference = fc
      .tuple(
        fc.constantFrom(
          '',
          '/',
          '//',
          '\\',
          '\\\\',
          '../',
          '?',
          'https:',
          'http:',
          'file:',
          'file:/',
          'file:///',
          'custom:',
        ),
        fc.array(fc.constantFrom('a', '/', '\\', '.', '..', '%2e', 'C:', ':', '?', '#', '\t', '\n'), { maxLength: 12 }),
      )
      .map(([prefix, parts]) => `${prefix}${parts.join('')}`);
    fc.assert(
      fc.property(
        fc.oneof(
          reference,
          fc.constantFrom(
            '',
            './',
            '#fragment',
            '?query',
            'http://[',
            '/elsewhere/',
            'https://host.invalid/path/',
            'file:///C:/folder/',
            'custom:/folder/',
            'custom:opaque',
            'data:text/plain,hi',
            'javascript:alert(1)',
          ),
        ),
        reference,
        (href, url) => {
          const normalized = url.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '');
          const path = `${'d/'.repeat(href.length + url.length + 4)}story.html`;
          const changes =
            !normalized.startsWith('#') &&
            ['https://first.invalid/', 'http://second.invalid/', 'file:///'].some((origin) => {
              const page = new URL(path, origin);
              const base = URL.parse(href, page);
              if (base === null) return false;
              switch (base.protocol) {
                case 'data:':
                case 'javascript:':
                  return false;
                case 'vbscript:':
                default:
                  return URL.parse(url, base)?.href !== URL.parse(url, page)?.href;
              }
            });
          // Encode every character as a CSS escape, including quotes, backslashes and URL whitespace.
          const cssUrl = Array.from(url, (char) => `\\${char.codePointAt(0)?.toString(16)} `).join('');
          const check = () => {
            checkEntryStyleBase(html(href), entry(`a{background:url("${cssUrl}")}`));
          };
          let rejected = false;
          try {
            check();
          } catch {
            rejected = true;
          }
          expect(rejected).toBe(changes);
        },
      ),
      { numRuns: 2_000, examples: [['custom:', 'file:/']] },
    );
  });
});

describe('entry stylesheet URL values with a document base (#289)', () => {
  it.each([
    String.raw`url("https\3a //cdn.example/a.png")`,
    String.raw`url(https\3a //cdn.example/a.png)`,
    String.raw`url("\64 ata:image/png;base64,AAAA")`,
    String.raw`url("\2f published/a.png")`,
    String.raw`url("https\
://cdn.example/a.png")`,
    'url("https\\\r\n://cdn.example/a.png")',
    String.raw`url("https\00003a //cdn.example/\110000.png")`,
  ])('allows a decoded absolute or root-relative value: %s', (value) => {
    expect(() => {
      checkEntryStyleBase(html('/elsewhere/'), entry(`body { background: ${value} }`));
    }).not.toThrow();
  });

  it.each([String.raw`url("\2f published/a.png")`, String.raw`url(\2f published/a.png)`])(
    'rejects a decoded root-relative value with an origin-changing base: %s',
    (value) => {
      expect(() => {
        checkEntryStyleBase(html('https://elsewhere.example/'), entry(`body { background: ${value} }`));
      }).toThrow(/base.*relative.*stylesheet/i);
    },
  );

  it('uses the first live base element', () => {
    expect(() => {
      checkEntryStyleBase(
        `${html('/elsewhere/')}<base href="https://ignored.example/">`,
        entry('body { background: url(/published/a.png) }'),
      );
    }).not.toThrow();
  });

  it('checks later relative URLs after an allowed root-relative one', () => {
    expect(() => {
      checkEntryStyleBase(html('/elsewhere/'), entry('body { background: url(/a.png), url(b.png) }'));
    }).toThrow(/base.*relative.*stylesheet/i);
  });

  it.each(['https:elsewhere.example', 'http:elsewhere.example'])(
    'rejects root-relative CSS when the base can specify an origin on another deployment scheme: %s',
    (href) => {
      expect(() => {
        checkEntryStyleBase(html(href), entry('body { background: url(/published/a.png) }'));
      }).toThrow(/base.*relative.*stylesheet/i);
    },
  );

  it.each(['data:text/plain,hi', 'javascript:alert(1)'])(
    'allows stylesheet assets when the browser ignores the base URL scheme: %s',
    (href) => {
      expect(() => {
        checkEntryStyleBase(html(href), entry('body { background: url(/published/a.png) }'));
      }).not.toThrow();
    },
  );

  it.each(['https:image.png', 'http:image.png', 'file:image.png'])(
    'rejects a scheme-prefixed CSS value that still resolves against the base: %s',
    (value) => {
      expect(() => {
        checkEntryStyleBase(html('/elsewhere/'), entry(`body { background: url(${value}) }`));
      }).toThrow(/base.*relative.*stylesheet/i);
    },
  );

  it.each(['', '#fragment'])('allows relative CSS when the base preserves its resolution: %s', (href) => {
    expect(() => {
      checkEntryStyleBase(html(href), entry('body { background: url(image.png) }'));
    }).not.toThrow();
  });

  it.each([2, 16])('rejects a relative URL with %i parent segments without clamping away the difference', (depth) => {
    expect(() => {
      checkEntryStyleBase(html('../'), entry(`body { background: url(${'../'.repeat(depth)}image.png) }`));
    }).toThrow(/base.*relative.*stylesheet/i);
  });

  it('keeps other opaque base schemes subject to URL resolution', () => {
    expect(() => {
      checkEntryStyleBase(html('vbscript:opaque'), entry('body { background: url(/image.png) }'));
    }).toThrow(/base.*relative.*stylesheet/i);
  });
});
