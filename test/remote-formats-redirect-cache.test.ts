import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compile } from '../src/compiler.js';
import { readRecord } from '../src/format-cache.js';
import { fetchDirectFormat } from '../src/remote-formats.js';
import {
  formatJs,
  isolateFormatEnvironment,
  markerOf,
  startFormatServer,
  storySource,
} from './helpers/format-server.js';

isolateFormatEnvironment('redirect-cache');

const VALIDATORS = [
  { header: 'etag', request: 'if-none-match', value: '"shared"', different: '"second"' },
  {
    header: 'last-modified',
    request: 'if-modified-since',
    value: 'Mon, 05 Oct 2026 10:00:00 GMT',
    different: 'Tue, 06 Oct 2026 10:00:00 GMT',
  },
] as const;

describe.each(VALIDATORS)('redirected format cache with $header (#604)', (validator) => {
  it.each(
    ['relative redirect', 'cross-origin redirect', 'changed intermediate hop'].flatMap((redirect) =>
      ['direct download', 'compiler'].map((api) => ({ redirect, api })),
    ),
  )('revalidates only the final resource via $api and $redirect', async ({ redirect, api }) => {
    const files = await startFormatServer();
    let version = '1.0.0';
    let hop = '/first';
    const seen: { path: string | undefined; conditional: string | string[] | undefined }[] = [];
    const front = await startFormatServer();
    for (const server of [front, files]) {
      for (const path of ['/latest', '/first', '/second', '/1.0.0/format.js', '/2.0.0/format.js']) {
        server.routes.set(path, (req, res) => {
          const conditional = req.headers[validator.request];
          seen.push({ path: req.url, conditional });
          if (path === '/latest' || path === '/first' || path === '/second') {
            const target =
              path === '/latest' && redirect === 'changed intermediate hop' ? hop : `/${version}/format.js`;
            res.writeHead(302, { location: redirect === 'cross-origin redirect' ? files.origin + target : target });
            res.end();
          } else {
            res.setHeader(validator.header, validator.value);
            res.statusCode = conditional === validator.value ? 304 : 200;
            res.end(formatJs('Review', version, version));
          }
        });
      }
    }
    const url = `${front.origin}/latest`;
    const obtain = async (): Promise<string | undefined> =>
      api === 'direct download'
        ? (await fetchDirectFormat(url)).version
        : markerOf((await compile({ sources: storySource('Review'), formatUrls: [url], useTweegoPath: false })).output);

    expect(await obtain()).toBe('1.0.0');
    seen.length = 0;
    hop = '/second';
    expect(await obtain()).toBe('1.0.0');
    const unchanged = [...seen];
    seen.length = 0;
    version = '2.0.0';
    expect(await obtain()).toBe('2.0.0');
    expect(unchanged).toEqual([
      { path: '/latest', conditional: undefined },
      ...(redirect === 'changed intermediate hop' ? [{ path: '/second', conditional: undefined }] : []),
      { path: '/1.0.0/format.js', conditional: validator.value },
    ]);
    expect(seen).toEqual([
      { path: '/latest', conditional: undefined },
      ...(redirect === 'changed intermediate hop' ? [{ path: '/second', conditional: undefined }] : []),
      { path: '/2.0.0/format.js', conditional: undefined },
    ]);
    expect(await obtain()).toBe('2.0.0');
    expect(await obtain()).toBe('2.0.0');
    expect(readRecord({ kind: 'url', url })?.downloadUrl).toBe(url);
  });

  it('refreshes legacy cache records without a known validator resource', async () => {
    let value: string = validator.value;
    let version = '1.0.0';
    const seen: (string | string[] | undefined)[] = [];
    const server = await startFormatServer({
      '/format.js': (req, res) => {
        seen.push(req.headers[validator.request]);
        res.setHeader(validator.header, value);
        res.statusCode = req.headers[validator.request] === value ? 304 : 200;
        res.end(formatJs('Review', version, version));
      },
    });
    const url = `${server.origin}/format.js`;
    const first = await fetchDirectFormat(url);
    const recordPath = join(dirname(dirname(first.filename)), 'record.json');
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    delete record['validatorUrl'];
    writeFileSync(recordPath, JSON.stringify(record));
    const offline = await compile({
      sources: storySource('Review'),
      formatUrls: [url],
      useTweegoPath: false,
      noRemote: true,
    });
    expect(markerOf(offline.output)).toBe('1.0.0');
    version = '2.0.0';
    expect((await fetchDirectFormat(url)).version).toBe('2.0.0');
    value = validator.different;
    version = '3.0.0';
    expect((await fetchDirectFormat(url)).version).toBe('3.0.0');
    expect((await fetchDirectFormat(url)).version).toBe('3.0.0');
    expect(seen).toEqual([undefined, undefined, validator.value, validator.different]);
  });
});

describe('redirect response identity (#604)', () => {
  it('ignores redirect fragments and refreshes a new target with a different ETag', async () => {
    let target = '/a#first';
    const seen: (string | string[] | undefined)[] = [];
    const server = await startFormatServer({
      '/latest': (_req, res) => {
        res.writeHead(302, { location: target });
        res.end();
      },
      '/a': (req, res) => {
        seen.push(req.headers['if-none-match']);
        res.setHeader('etag', '"a"');
        res.statusCode = req.headers['if-none-match'] === '"a"' ? 304 : 200;
        res.end(formatJs('Review', '1.0.0'));
      },
      '/b': (req, res) => {
        seen.push(req.headers['if-none-match']);
        res.setHeader('etag', '"b"');
        res.end(formatJs('Review', '2.0.0'));
      },
      '/unsolicited': (_req, res) => {
        res.writeHead(304);
        res.end();
      },
    });
    const url = `${server.origin}/latest`;
    expect((await fetchDirectFormat(url)).version).toBe('1.0.0');
    target = '/a#second';
    expect((await fetchDirectFormat(url)).version).toBe('1.0.0');
    target = '/b';
    expect((await fetchDirectFormat(url)).version).toBe('2.0.0');
    expect(seen).toEqual([undefined, '"a"', undefined]);
    target = '/unsolicited';
    await expect(fetchDirectFormat(url)).rejects.toThrow('304');
    expect(readRecord({ kind: 'url', url })?.version).toBe('2.0.0');
  });
});
