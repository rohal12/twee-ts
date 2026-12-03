import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compile, compileToFile } from '../src/compiler.js';
import { getFilenames } from '../src/filesystem.js';
import { identify, nodeIdentityFileSystem } from '../src/path-identity.js';
import type { Diagnostic } from '../src/types.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('directory identity work (#609)', () => {
  it.each(['discovery', 'compile', 'file output', 'owned directory'] as const)(
    'does not resolve every ordinary directory during %s',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'twee-directory-work-'));
      roots.push(root);
      const source = join(root, 'story');
      mkdirSync(source);
      const intermediate = new Set<string>();
      let leaf = source;
      for (let i = 0; i < 80; i++) {
        leaf = join(leaf, 'a');
        mkdirSync(leaf);
        intermediate.add(identify(leaf).absolute);
      }
      const passage = join(leaf, 'start.tw');
      writeFileSync(passage, ':: Start\nHi');
      const output = join(root, 'out.json');
      const owned = join(leaf, 'build');
      mkdirSync(owned);
      writeFileSync(join(owned, 'generated.tw'), ':: Generated\nOutput');
      const realpath = vi.spyOn(nodeIdentityFileSystem, 'realpath');
      let count: number;
      let loaded: boolean;
      let diagnostics: readonly Diagnostic[];
      if (mode === 'compile' || mode === 'file output') {
        // The compiler must still visit the file, rather than avoiding the work by dropping the tree.
        rmSync(owned, { recursive: true });
        const options = { sources: [source], outputMode: 'json' as const };
        const result = await (mode === 'compile' ? compile(options) : compileToFile({ ...options, outFile: output }));
        count = result.story.passages.length;
        loaded = result.story.passages.some((p) => p.name === 'Start');
        diagnostics = result.diagnostics;
      } else {
        const result = getFilenames([source], {
          files: [],
          dirs: mode === 'owned directory' ? [owned] : [],
        });
        count = result.filenames.length;
        loaded = result.files.some((file) => file.key === identify(passage).key);
        diagnostics = result.diagnostics;
      }
      expect(count).toBe(mode === 'discovery' ? 2 : 1);
      expect(loaded).toBe(true);
      expect(diagnostics).toEqual([]);
      // Identifying the leaf file may resolve its parent; intermediate directories need no identities.
      const resolved = new Set(realpath.mock.calls.map(([path]) => path).filter((path) => intermediate.has(path)));
      expect(resolved.size).toBeLessThanOrEqual(1);
    },
  );
});
