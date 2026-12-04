/**
 * URLs built from `import.meta.url` in an entry (#274): the entry runs as a classic script inside the
 * story page, so `new URL('./image.png', import.meta.url)` and Vite's worker URLs must give valid URLs that
 * find the files the build writes (or the dev server serves), whichever way the entry is bundled (inside
 * the build as its only input, in a build of its own next to the user's input, or for the dev server),
 * under the default, an absolute and a relative `base`, and for a nested `outputFilename`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import type { BuildEnvironmentOptions, InlineConfig } from 'vite';
import { runInNewContext } from 'node:vm';
import { tweeTsPlugin } from '../src/plugins/vite.js';
import { decompileHTML } from '../src/html-parser.js';
import {
  COMPILE,
  STORY,
  buildFiles,
  cleanUp,
  makeProject,
  startServer,
  textOf,
  userScript,
} from './helpers/plugins.js';

afterEach(cleanUp);

const FILES = {
  'story/start.tw': STORY,
  'image.png': Buffer.from([1, 2, 3]),
  'worker.js': 'postMessage(42);',
  'extra.js': 'globalThis.extra = 1;',
};

/** The entries under test: what each reads or builds, and the script that records it in `globalThis.out`. */
const ENTRIES = {
  'an inlined asset URL': 'out.url = new URL("./image.png", import.meta.url).href;',
  'an asset URL that is not inlined': 'out.url = new URL("./image.png?no-inline", import.meta.url).href;',
  'a worker URL': 'new Worker(new URL("./worker.js", import.meta.url), { type: "module" });',
  'a worker imported with ?worker&inline': 'import Worker from "./worker.js?worker&inline"; out.ctor = typeof Worker;',
  'an imported image': 'import image from "./image.png"; out.url = image;',
  'an imported image that is not inlined': 'import image from "./image.png?no-inline"; out.url = image;',
} as const;

type Branch = 'inside the build' | 'a build of its own' | 'the dev server';
const BRANCHES: readonly Branch[] = ['inside the build', 'a build of its own', 'the dev server'];

interface Observed {
  url?: string;
  ctor?: string;
  worker?: string;
  base?: string;
  publicUrl?: string;
}

/** Runs a story script as the story page would: a classic script, with a Worker that records its URL. */
function run(script: string, pageUrl: string, baseURI = pageUrl): Observed {
  const out: Observed = {};
  class Worker {
    readonly url: string;
    constructor(url: URL | string) {
      this.url = String(url);
      out.worker = this.url;
    }
  }
  runInNewContext(script, { out, URL, Worker, document: { URL: pageUrl, baseURI }, window: {} });
  return out;
}

/** What is wrong with the files a script found, or undefined: inlined data, a function, or a file that is served or written. */
function foundProblem(out: Observed, check: (found: string) => string | undefined): string | undefined {
  const found = out.url ?? out.worker;
  if (found === undefined)
    return out.ctor === 'function' ? undefined : 'the script found neither a URL nor a constructor';
  if (found.startsWith('data:'))
    return found.startsWith('data:image/png;base64,') ? undefined : `an odd data URL: ${found}`;
  return check(found);
}

async function devProblem(
  common: InlineConfig,
  deployedAt: string,
  outputFilename: string,
): Promise<string | undefined> {
  const { url } = await startServer({ ...common, server: { watch: null } });
  const page = await fetch(`${url}${deployedAt}${outputFilename}`);
  if (page.status !== 200) return `the story page answered ${page.status}`;
  const out = run(userScript(await page.text()), `${url}${deployedAt}${outputFilename}`);
  const problem = foundProblem(out, (found) =>
    new URL(found).origin === new URL(url).origin ? undefined : `${found} is outside the dev server`,
  );
  if (problem !== undefined) return problem;
  const found = out.url ?? out.worker;
  if (found === undefined || found.startsWith('data:')) return undefined;
  const asset = await fetch(found);
  if (asset.status !== 200) return `${found} answered ${asset.status}`;
  return asset.headers.get('content-type') === 'application/octet-stream' ? `${found} has no media type` : undefined;
}

async function buildProblem(
  common: InlineConfig,
  branch: Branch,
  dir: string,
  deployedAt: string,
  outputFilename: string,
): Promise<string | undefined> {
  const files = await buildFiles({
    ...common,
    build: {
      ...common.build,
      ...(branch === 'a build of its own' ? { rolldownOptions: { input: join(dir, 'extra.js') } } : {}),
    },
  });
  const out = run(userScript(textOf(files.get(outputFilename))), `http://localhost${deployedAt}${outputFilename}`);
  return foundProblem(out, (found) => {
    // The URL names a file the build wrote, under the folder the story is deployed in.
    const { pathname } = new URL(found);
    return pathname.startsWith(deployedAt) && files.has(pathname.slice(deployedAt.length))
      ? undefined
      : `${found} is no file of the build`;
  });
}

interface Setup {
  readonly base: string;
  readonly outputFilename: string;
}
const SETUPS: readonly Setup[] = [
  { base: '/', outputFilename: 'index.html' },
  { base: '/app/', outputFilename: 'index.html' },
  { base: '/published', outputFilename: 'index.html' },
  { base: '/published/', outputFilename: 'index.html' },
  { base: './', outputFilename: 'index.html' },
  { base: '/', outputFilename: 'nested/story.html' },
  { base: '/published', outputFilename: 'nested/story.html' },
  { base: '/published/', outputFilename: 'nested/story.html' },
  // Vite makes file URLs relative to the page here, which is not the output folder (#289).
  { base: './', outputFilename: 'nested/story.html' },
  { base: './', outputFilename: 'a/b/story.html' },
  { base: '', outputFilename: 'nested/story.html' },
];

describe.each(SETUPS)('an entry under base $base and outputFilename $outputFilename', ({ base, outputFilename }) => {
  describe.each(Object.entries(ENTRIES))('with %s', (_name, code) => {
    it.each(BRANCHES)('gives a script that runs and URLs that find their files: %s', async (branch) => {
      const dir = makeProject({ ...FILES, 'entry.js': `const out = globalThis.out;\n${code}\n` });
      const plugin = tweeTsPlugin({
        sources: [join(dir, 'story')],
        format: 'test-format-1',
        entry: join(dir, 'entry.js'),
        outputFilename,
        compileOptions: COMPILE,
      });
      const common: InlineConfig = { root: dir, base, publicDir: false, plugins: [plugin] };
      // The page URL is where the story is deployed: under the base, which a relative base leaves at the site root.
      const deployedAt = base === './' || base === '' ? '/' : `${base.replace(/\/$/, '')}/`;

      const problem =
        branch === 'the dev server'
          ? await devProblem(common, deployedAt, outputFilename)
          : await buildProblem(common, branch, dir, deployedAt, outputFilename);
      expect(problem).toBeUndefined();
    });
  });
});

const OWN_INPUT = (dir: string): BuildEnvironmentOptions => ({ rolldownOptions: { input: join(dir, 'extra.js') } });

describe.each(BRANCHES)('authored bindings and entry URLs in %s (#592)', (branch) => {
  it('reads the page URL only when the authored code uses it', async () => {
    const dir = makeProject({
      ...FILES,
      'entry.js': 'out.read = (document) => import.meta.url;',
    });
    const common: InlineConfig = {
      root: dir,
      publicDir: false,
      plugins: [
        tweeTsPlugin({
          sources: [join(dir, 'story')],
          entry: join(dir, 'entry.js'),
          format: 'test-format-1',
          compileOptions: COMPILE,
        }),
      ],
    };
    let script: string;
    if (branch === 'the dev server') {
      const { url } = await startServer({ ...common, server: { watch: null } });
      script = userScript(await (await fetch(url)).text());
    } else {
      const files = await buildFiles({ ...common, build: branch === 'a build of its own' ? OWN_INPUT(dir) : {} });
      script = userScript(textOf(files.get('index.html')));
    }
    const out = { read: (_document: object): string => '' };
    const context: { out: typeof out; document?: { URL: string } } = { out };
    runInNewContext(script, context);
    context.document = { URL: 'https://story.example/first.html' };
    expect(out.read({ URL: 'https://wrong.invalid/' })).toBe(context.document.URL);
    context.document.URL = 'https://story.example/second.html';
    expect(out.read({ URL: 'https://wrong.invalid/' })).toBe(context.document.URL);
  });

  it.each(['./', '/published/'])(
    'keeps late asset URL replacements independent of local bindings under %s',
    async (base) => {
      const dir = makeProject({
        ...FILES,
        'entry.js': `function read(document, globalThis, __tweeTsEntryGlobals, __tweeTsEntryGlobals_) {
  return new URL('./image.png?no-inline', import.meta.url).href;
}
out.url = read({ URL: 'https://wrong.invalid/' }, {}, {}, {});`,
      });
      const outputFilename = 'nested/story.html';
      const common: InlineConfig = {
        root: dir,
        base,
        publicDir: false,
        build: { minify: false },
        plugins: [
          tweeTsPlugin({
            sources: [join(dir, 'story')],
            entry: join(dir, 'entry.js'),
            format: 'test-format-1',
            outputFilename,
            compileOptions: COMPILE,
          }),
        ],
      };
      const deployedAt = base === './' ? '/' : base;
      const problem =
        branch === 'the dev server'
          ? await devProblem(common, deployedAt, outputFilename)
          : await buildProblem(common, branch, dir, deployedAt, outputFilename);
      expect(problem).toBeUndefined();
    },
  );

  it.each(['index.html', 'nested/story.html'])('keeps the browser URL for %s', async (outputFilename) => {
    const dir = makeProject({
      ...FILES,
      'bindings.js': `export const document = { URL: 'https://wrong.invalid/imported' };
export const URL = class { constructor() { throw new Error('captured imported URL'); } };
export const globalThis = {};
export function imported(document, URL, globalThis, $inject_import_meta_url, __tweeTsEntryUrl, __tweeTsEntryUrl_) { return import.meta.url; }`,
      'entry.js': `import { document, URL, globalThis, imported } from './bindings.js';
const local = () => {
  const document = { URL: 'https://wrong.invalid/local' };
  const URL = class { constructor() { throw new Error('captured local URL'); } };
  const globalThis = {};
  const $inject_import_meta_url = 'wrong';
  const __tweeTsEntryUrl = 'wrong';
  const __tweeTsEntryUrl_ = 'wrong';
  return [import.meta.url, document, URL, globalThis, $inject_import_meta_url, __tweeTsEntryUrl, __tweeTsEntryUrl_];
};
function parameter(document, URL, globalThis, $inject_import_meta_url, __tweeTsEntryUrl, __tweeTsEntryUrl_) { return import.meta.url; }
out.urls = [import.meta.url, local()[0], parameter(document, URL, globalThis, 'wrong'), imported(document, URL, globalThis, 'wrong')];`,
    });
    const common: InlineConfig = {
      root: dir,
      base: './',
      publicDir: false,
      plugins: [
        tweeTsPlugin({
          sources: [join(dir, 'story')],
          entry: join(dir, 'entry.js'),
          format: 'test-format-1',
          outputFilename,
          compileOptions: COMPILE,
        }),
      ],
    };
    let script: string;
    if (branch === 'the dev server') {
      const { url } = await startServer({ ...common, server: { watch: null } });
      script = userScript(await (await fetch(`${url}/${outputFilename}`)).text());
    } else {
      const files = await buildFiles({ ...common, build: branch === 'a build of its own' ? OWN_INPUT(dir) : {} });
      script = userScript(textOf(files.get(outputFilename)));
    }
    const out: { urls?: string[] } = {};
    const pageUrl = `https://story.example/app/${outputFilename}`;
    runInNewContext(script, { out, URL, document: { URL: pageUrl } });
    const expected = outputFilename === 'index.html' ? pageUrl : 'https://story.example/app/';
    expect(out.urls).toEqual(Array<string>(4).fill(expected));
  });
});

describe('a relative base and a nested outputFilename (#289)', () => {
  it.each(['inside the build', 'a build of its own'] as const)(
    'gives the stylesheet a URL that finds a file that is not inlined: %s',
    async (branch) => {
      const dir = makeProject({
        ...FILES,
        'style.css': 'body { background: url("./image.png?no-inline"); }',
        'entry.js': 'import "./style.css";\n',
      });
      const plugin = tweeTsPlugin({
        sources: [join(dir, 'story')],
        format: 'test-format-1',
        entry: join(dir, 'entry.js'),
        outputFilename: 'nested/story.html',
        compileOptions: COMPILE,
      });
      const files = await buildFiles({
        root: dir,
        base: './',
        publicDir: false,
        plugins: [plugin],
        build: branch === 'a build of its own' ? OWN_INPUT(dir) : {},
      });
      const html = textOf(files.get('nested/story.html'));
      const style = /<style[^>]*id="twine-user-stylesheet"[^>]*>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
      const url = /url\("?([^")]+)"?\)/.exec(style)?.[1] ?? '';
      const found = new URL(url, 'http://localhost/nested/story.html').pathname.slice(1);
      expect(url).not.toMatch(/^data:/);
      expect(files.has(found)).toBe(true);
    },
  );
});

describe.each(BRANCHES)('entry URL rendering with %s (#601)', (branch) => {
  it.each(
    ['./', '/published', '/published/', 'https://story.example/published', 'https://story.example/published/'].flatMap(
      (base) => (base.startsWith('https:') ? [true, false] : [true]).map((custom) => ({ base, custom })),
    ),
  )('uses the deployment URL or custom renderBuiltUrl under $base with custom $custom', async ({ base, custom }) => {
    const dir = makeProject({
      ...FILES,
      'entry.js': 'out.url = new URL("./image.png?no-inline", import.meta.url).href;\n',
    });
    const plugin = tweeTsPlugin({
      sources: [join(dir, 'story')],
      format: 'test-format-1',
      entry: join(dir, 'entry.js'),
      outputFilename: 'nested/story.html',
      compileOptions: COMPILE,
    });
    const common: InlineConfig = {
      root: dir,
      base,
      publicDir: false,
      plugins: [plugin],
      experimental: custom ? { renderBuiltUrl: (filename) => `https://cdn.example/${filename}` } : {},
    };
    let script: string;
    let pageUrl = 'https://story.example/published/nested/story.html';
    if (branch === 'the dev server') {
      const { url } = await startServer({ ...common, server: { watch: null } });
      const deployedAt = base === './' ? '/' : `${new URL(base, url).pathname.replace(/\/$/, '')}/`;
      pageUrl = `${url}${deployedAt}nested/story.html`;
      script = userScript(await (await fetch(pageUrl)).text());
    } else {
      const files = await buildFiles({ ...common, build: branch === 'a build of its own' ? OWN_INPUT(dir) : {} });
      script = userScript(textOf(files.get('nested/story.html')));
    }
    expect(run(script, pageUrl).url).toBe(
      custom ? 'https://cdn.example/image.png' : new URL('/published/image.png', pageUrl).href,
    );
  });
});

describe('a full deployment base in development (#603)', () => {
  it.each(
    ['https://cdn.invalid/published', 'https://cdn.invalid/published/'].flatMap((base) =>
      [false, true].map((configHook) => ({ base, configHook })),
    ),
  )('serves entry resources locally under $base with config hook $configHook', async ({ base, configHook }) => {
    const dir = makeProject({
      ...FILES,
      'public/logo.png': Buffer.from([4, 5, 6]),
      'style.css': 'body { background: url("./image.png?no-inline"); }',
      'entry.js': `import image from './image.png?no-inline';
          import logo from '/logo.png?no-inline';
          import './style.css';
          out.url = image; out.publicUrl = logo; out.base = import.meta.env.BASE_URL;
          new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });`,
    });
    const { url } = await startServer({
      root: dir,
      base,
      server: { watch: null },
      plugins: [
        ...(configHook ? [{ name: 'deployment-base', config: () => ({ base }) }] : []),
        tweeTsPlugin({
          sources: [join(dir, 'story')],
          entry: join(dir, 'entry.js'),
          outputFilename: 'nested/story.html',
          format: 'test-format-1',
          compileOptions: COMPILE,
        }),
      ],
    });
    const pageUrl = `${url}/published/nested/story.html`;
    const page = await fetch(pageUrl);
    expect(page.status).toBe(200);
    const html = await page.text();
    const out = run(userScript(html), pageUrl);
    expect(out.base).toBe('/published/');
    const style = decompileHTML(html).story.passages.find((p) => p.tags.includes('stylesheet'))?.text ?? '';
    const cssUrl = /url\("?([^"\)]+)"?\)/.exec(style)?.[1];
    expect(cssUrl).toBe('/published/image.png');
    for (const resource of [out.url, out.publicUrl, out.worker, cssUrl]) {
      expect(resource).toBeDefined();
      const assetUrl = new URL(resource ?? '', pageUrl);
      expect(assetUrl.origin).toBe(url);
      expect(assetUrl.pathname).toMatch(/^\/published\//);
      const response = await fetch(assetUrl);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).not.toContain('text/html');
    }
  });
});

describe.each(BRANCHES)('a document base with %s (#595)', (branch) => {
  it.each(['root-relative', 'absolute'] as const)(
    'accepts many $0 stylesheet URLs with a long base (#611)',
    async (kind) => {
      const href = `/${'a/'.repeat(4_000)}`;
      const dir = makeProject({
        ...FILES,
        'head.html': `<base href="${href}">`,
        'entry.js': 'import "./style.css";',
        'style.css': Array.from(
          { length: 4_000 },
          (_, i) => `.a${i}{background:url(${kind === 'absolute' ? 'https://cdn.invalid' : ''}/image.png?n=${i})}`,
        ).join(''),
        'public/image.png': Buffer.from([1, 2, 3]),
      });
      const config: InlineConfig = {
        root: dir,
        base: '/',
        plugins: [
          tweeTsPlugin({
            sources: [join(dir, 'story')],
            entry: join(dir, 'entry.js'),
            format: 'test-format-1',
            compileOptions: { ...COMPILE, headFile: join(dir, 'head.html') },
          }),
        ],
      };
      let output: string;
      if (branch === 'the dev server') {
        const { url } = await startServer({ ...config, server: { watch: null } });
        const response = await fetch(url);
        output = await response.text();
      } else {
        const files = await buildFiles({
          ...config,
          build: { ...(branch === 'a build of its own' ? OWN_INPUT(dir) : {}), cssMinify: false },
        });
        output = textOf(files.get('index.html'));
      }
      expect(output).toContain(`<base href="${href}">`);
      expect(output).toContain('tw-storydata');
      expect(output).toContain('/image.png?n=3999');
    },
  );

  it.each(
    [undefined, '/', '/published/'].flatMap((base) =>
      ['index.html', 'nested/story.html'].map((outputFilename) => ({ base, outputFilename })),
    ),
  )('anchors an imported asset with Vite base $base as $outputFilename', async ({ base, outputFilename }) => {
    const dir = makeProject({
      ...FILES,
      'head.html': '<base href="https://elsewhere.example/">',
      'entry.js': 'import image from "./image.png?no-inline"; out.url = image;',
    });
    const common: InlineConfig = {
      root: dir,
      ...(base === undefined ? {} : { base }),
      publicDir: false,
      plugins: [
        tweeTsPlugin({
          sources: [join(dir, 'story')],
          entry: join(dir, 'entry.js'),
          format: 'test-format-1',
          outputFilename,
          compileOptions: { ...COMPILE, headFile: join(dir, 'head.html') },
        }),
      ],
    };
    const deployedAt = base ?? '/';
    let origin: string;
    let script: string;
    let asset: string | Uint8Array | undefined;
    if (branch === 'the dev server') {
      const { url } = await startServer({ ...common, server: { watch: null } });
      origin = url;
      script = userScript(await (await fetch(`${url}${deployedAt}${outputFilename}`)).text());
      asset = new Uint8Array(await (await fetch(`${url}${deployedAt}image.png`)).arrayBuffer());
    } else {
      const files = await buildFiles({
        ...common,
        build: branch === 'a build of its own' ? OWN_INPUT(dir) : {},
      });
      origin = 'https://story.example';
      script = userScript(textOf(files.get(outputFilename)));
      asset = files.get('image.png');
    }
    const out = run(script, `${origin}${deployedAt}${outputFilename}`, 'https://elsewhere.example/');
    expect(out.url).toBe(`${origin}${deployedAt}image.png`);
    expect(typeof asset === 'string' ? asset : [...(asset ?? [])]).toEqual([1, 2, 3]);
  });
});

describe.each(['inside the build', 'a build of its own'] as const)('a document base with %s (#289)', (branch) => {
  describe.each(['index.html', 'nested/story.html'])('output %s', (outputFilename) => {
    it.each(['an asset URL that is not inlined', 'a worker URL'] as const)(
      'anchors %s to the story location',
      async (kind) => {
        const dir = makeProject({ ...FILES, 'head.html': '<base href="/elsewhere/">', 'entry.js': ENTRIES[kind] });
        const files = await buildFiles({
          root: dir,
          base: './',
          publicDir: false,
          plugins: [
            tweeTsPlugin({
              sources: [join(dir, 'story')],
              entry: join(dir, 'entry.js'),
              format: 'test-format-1',
              outputFilename,
              compileOptions: { ...COMPILE, headFile: join(dir, 'head.html') },
            }),
          ],
          build: branch === 'a build of its own' ? OWN_INPUT(dir) : {},
        });
        const out = run(
          userScript(textOf(files.get(outputFilename))),
          `http://localhost/published/${outputFilename}`,
          'http://localhost/elsewhere/',
        );
        const found = out.url ?? out.worker ?? '';
        const url = new URL(found);
        expect(url.pathname).toMatch(/^\/published\//);
        expect(files.has(url.pathname.slice('/published/'.length))).toBe(true);
      },
    );
  });

  it.each([
    'absolute base',
    'absolute CSS override',
    'inlined asset',
    'inert base markup',
    'escaped absolute URL',
    'full deployment URL',
    'invalid base URL',
  ] as const)('keeps stylesheet assets usable with %s', async (setup) => {
    const dir = makeProject({
      ...FILES,
      'head.html':
        setup === 'inert base markup'
          ? '<!-- <base href="/elsewhere/"> --><template><base href="/elsewhere/"></template>'
          : `<base href="${setup === 'full deployment URL' ? 'https://elsewhere.example/' : setup === 'invalid base URL' ? 'http://[' : '/elsewhere/'}">`,
      'entry.js': 'import "./style.css";',
      'style.css':
        setup === 'escaped absolute URL'
          ? 'body { background: url("https\\3a //cdn.example/image.png"); }'
          : `body { background: url("./image.png${setup === 'inlined asset' ? '' : '?no-inline'}"); }`,
    });
    const files = await buildFiles({
      root: dir,
      base:
        setup === 'absolute base'
          ? '/published/'
          : setup === 'full deployment URL'
            ? 'https://story.example/published/'
            : './',
      publicDir: false,
      plugins: [
        tweeTsPlugin({
          sources: [join(dir, 'story')],
          entry: join(dir, 'entry.js'),
          format: 'test-format-1',
          outputFilename: 'nested/story.html',
          compileOptions: { ...COMPILE, headFile: join(dir, 'head.html') },
        }),
      ],
      experimental:
        setup === 'absolute CSS override' ? { renderBuiltUrl: (filename) => `https://cdn.example/${filename}` } : {},
      build: { ...(branch === 'a build of its own' ? OWN_INPUT(dir) : {}), cssMinify: false },
    });
    expect(files.has('nested/story.html')).toBe(true);
  });

  it.each(['head file', 'format template'] as const)(
    'diagnoses relative stylesheet assets with a base in the %s',
    async (where) => {
      const format = `window.storyFormat(${JSON.stringify({ name: 'Base', version: '1.0.0', source: '<html><head><base href="/elsewhere/"></head><body>{{STORY_DATA}}</body></html>' })});`;
      const dir = makeProject({
        ...FILES,
        'head.html': '<base href="/elsewhere/">',
        'formats/base/format.js': format,
        'entry.js': 'import "./style.css";',
        'style.css': 'body { background: url("./image.png?no-inline"); }',
      });
      await expect(
        buildFiles({
          root: dir,
          base: './',
          publicDir: false,
          plugins: [
            tweeTsPlugin({
              sources: [join(dir, 'story')],
              entry: join(dir, 'entry.js'),
              outputFilename: 'nested/story.html',
              format: where === 'head file' ? 'test-format-1' : 'base',
              compileOptions:
                where === 'head file'
                  ? { ...COMPILE, headFile: join(dir, 'head.html') }
                  : { ...COMPILE, formatPaths: [join(dir, 'formats')] },
            }),
          ],
          build: branch === 'a build of its own' ? OWN_INPUT(dir) : {},
        }),
      ).rejects.toThrow(/base.*relative.*stylesheet/i);
    },
  );

  it.each([
    { href: 'https://elsewhere.example/', base: '/published/', override: false },
    { href: '//elsewhere.example/', base: '/published/', override: false },
    { href: 'https://elsewhere.example/', base: './', override: true },
    { href: '/elsewhere/', base: '/published/', override: true },
  ])('diagnoses stylesheet URLs redirected by $href with Vite base $base and override $override', async (setup) => {
    const dir = makeProject({
      ...FILES,
      'head.html': `<base href="${setup.href}">`,
      'entry.js': 'import "./style.css";',
      'style.css': 'body { background: url("./image.png?no-inline"); }',
    });
    await expect(
      buildFiles({
        root: dir,
        base: setup.base,
        publicDir: false,
        plugins: [
          tweeTsPlugin({
            sources: [join(dir, 'story')],
            entry: join(dir, 'entry.js'),
            outputFilename: 'nested/story.html',
            format: 'test-format-1',
            compileOptions: { ...COMPILE, headFile: join(dir, 'head.html') },
          }),
        ],
        experimental: setup.override
          ? { renderBuiltUrl: (filename) => `${setup.base === './' ? '/published/' : ''}${filename}` }
          : {},
        build: branch === 'a build of its own' ? OWN_INPUT(dir) : {},
      }),
    ).rejects.toThrow(/base.*relative.*stylesheet/i);
  });
});
