import { describe, expect, it } from 'vitest';
import { compile } from '../src/compiler.js';
import { storyInspect } from '../src/inspect.js';
import { lint } from '../src/lint.js';

const FORMS = {
  wiki: (name: string) => `[[Go|${name}]]`,
  image: (name: string) => `[img[pic.png][${name}]]`,
  link: (name: string) => `<<link [[Go|${name}]]>><</link>>`,
  button: (name: string) => `<<button [[Go|${name}]]>><</button>>`,
  html: (name: string) => `<a data-passage="${name.replaceAll('"', '&quot;')}">Go</a>`,
};
const CONTEXTS = {
  passage: (text: string) => text,
  'macro string': (text: string) => `<<print ${JSON.stringify(text)}>>`,
  'script macro': (text: string) => `<<script>>$.wiki(${JSON.stringify(text)});<</script>>`,
  'script element': (text: string) => `<script>$.wiki(${JSON.stringify(text)});</script>`,
  'script passage': (text: string) => `$.wiki(${JSON.stringify(text)});`,
};

function sources(text: string, names: readonly string[], script = false, destinationTags = '') {
  return [
    {
      filename: 'quoted.tw',
      content:
        `:: StoryTitle\nQuoted names\n:: StoryData\n{"ifid":"12345678-1234-4234-8234-123456789ABC"}\n` +
        `:: Start\n${script ? 'Hello.' : text}\n` +
        (script ? `:: Code [script]\n${text}\n` : '') +
        names.map((name) => `:: ${name.replaceAll('\\', '\\\\')} ${destinationTags}\nText.\n`).join(''),
    },
  ];
}

describe.each(Object.entries(FORMS))('quoted passage names in %s (#593)', (_form, markup) => {
  describe.each(['"Room"', "'Room'", String.raw`"R\u006fom"`])('destination %s', (literal) => {
    it.each(Object.entries(CONTEXTS))('preserves an existing literal name in a %s', async (context, wrap) => {
      const script = context === 'script passage';
      for (const names of [[literal], [literal, 'Room'], ['Room']]) {
        const result = await compile({ sources: sources(wrap(markup(literal)), names, script), outputMode: 'json' });
        const map = storyInspect(result.story);
        const target = names.includes(literal) ? literal : 'Room';
        expect(map.links.get(script ? 'Code' : 'Start')).toEqual([target]);
        expect(map.brokenLinks).toEqual([]);
        expect(map.orphans).toEqual(names.filter((name) => name !== target));
      }
    });
  });

  it('uses exact names for lint too', async () => {
    const result = await lint({ sources: sources(markup('"Room"'), ['"Room"']) });
    expect(result.brokenLinks).toEqual([]);
    expect(result.orphans).toEqual([]);
  });

  it.each(['twine1', 'twine2'] as const)('retains an omitted literal destination for %s', async (target) => {
    const result = await compile({
      sources: sources(markup('"Room"'), ['"Room"'], false, '[Twine.private]').map((source) => ({
        ...source,
        content: `${source.content}:: Room\nText.\n`,
      })),
      outputMode: 'json',
    });
    const map = storyInspect(result.story, { target });
    expect(map.links.get('Start')).toEqual(['"Room"']);
    expect(map.brokenLinks).toEqual([{ from: 'Start', to: '"Room"', omission: { kind: 'tag', tag: 'Twine.private' } }]);
    expect(map.orphans).toEqual(['Room']);
  });
});

it('keeps evaluated macro string arguments independent of literal-name precedence', async () => {
  const result = await compile({
    sources: sources('<<goto "Room">> <<link "Go" "Room">><</link>> <<button "Go" "Room">><</button>>', [
      '"Room"',
      'Room',
    ]),
    outputMode: 'json',
  });
  const map = storyInspect(result.story);
  expect(map.links.get('Start')).toEqual(['Room']);
  expect(map.orphans).toEqual(['"Room"']);
});
