/**
 * Reads SugarCube 2 macro calls, link markup and HTML start tags the way SugarCube 2.37.3 does, so
 * the link check sees the same passage names that `[[…]]` links, `<<link>>`, `<<button>>`,
 * `<<goto>>` and elements with a `data-passage` attribute use when the story plays.
 *
 * Each step follows a part of SugarCube's macro parser:
 * - `findMacroTags` finds where a tag starts and ends (the parser's `lookahead` pattern);
 * - `parseMacroArgs` splits the text after the macro name into arguments (`parseArgs`);
 * - quoted arguments are evaluated as strict-mode JavaScript strings (`evalStringLiteral`).
 *
 * The scanners below copy SugarCube's own regular expressions, so they follow SugarCube's grammar
 * rather than ECMAScript's; where a pattern's `.` stops at a line terminator, the shared
 * ECMAScript set from `js-chars.ts` is used. JavaScript itself (scripts, `<script>` elements,
 * `<<script>>` bodies, TwineScript arguments, quoted strings) is read with acorn, through
 * `javascript-strings.ts`.
 *
 * Link and image markup is read as `parseSquareBracketedMarkup` reads it (see `link-markup.ts`).
 * Of the rest of the wikifier, only comments, `<script>` elements and `<<script>>` bodies are
 * told apart; other markup, such as verbatim text, is read as markup (see `findPassageLinks`).
 */
import { SUBSTITUTION, evalStringLiteral, javaScriptStrings } from './javascript-strings.js';
import type { ScriptMode } from './javascript-strings.js';
import { scriptsJQueryRuns, wikifiedElementAttributes } from './html-structure.js';
import { LINE_TERMINATORS, isLineTerminator } from './js-chars.js';
import { readSquareBracketedMarkup } from './link-markup.js';

/** A macro tag: `<<name args>>`, or a closing tag `<</name>>`. */
export interface MacroTag {
  /** The macro name, with a leading `/` for a closing tag. */
  readonly name: string;
  /** The text between the name (and the spaces after it) and the closing `>>`. */
  readonly args: string;
  /** Index of the opening `<<`. */
  readonly start: number;
  /** Index just past the closing `>>`. */
  readonly end: number;
}

/** What a macro argument evaluates to, as far as that is known without playing the story. */
export type MacroArg =
  /** A quoted string, or a bare word SugarCube keeps as text. */
  | { readonly type: 'string'; readonly value: string }
  /** A bare word SugarCube converts to a number. */
  | { readonly type: 'number'; readonly value: number }
  /** Link or image markup: `[[…]]` or `[img[…]]`. */
  | { readonly type: 'markup' }
  | { readonly type: 'null' }
  /** A variable, an expression, `setup`/`settings`, a boolean or `undefined`. */
  | { readonly type: 'other' };

/** The macros whose calls name a passage. SugarCube registers `<<button>>` with `<<link>>`'s handler. */
type PassageLinkMacro = 'goto' | 'link' | 'button';

/**
 * A passage named by link markup (`[[…]]`), by a `<<link>>`, `<<button>>` or `<<goto>>` call, or by the
 * `data-passage` attribute of an element.
 */
export interface PassageLink {
  /** What names it: link markup, a call of that macro, or an element's `data-passage` attribute. */
  readonly via: 'markup' | 'data-passage' | PassageLinkMacro;
  readonly passage: string;
}

/** An argument as SugarCube's lexer splits it, before its value is worked out. */
type LexedArg =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'expression'; readonly code: string }
  | { readonly kind: 'markup'; readonly text: string }
  | { readonly kind: 'word'; readonly text: string };

/** A tag, and where a `<<link`, `<<button` or `<<goto` first appears unquoted in its arguments, if it does. */
export interface ScannedTag {
  readonly tag: MacroTag;
  readonly innerCall: number | undefined;
}

// SugarCube's `Patterns.macroName`, preceded by the optional `/` of a closing tag.
const NAME_RE = /\/?[A-Za-z][\w-]*|[=-]/y;
const SPACES_RE = /\s*/y;
// What a SugarCube pattern's `.` does not match.
const LINE_TERMINATOR_RE = new RegExp(`[${LINE_TERMINATORS}]`, 'g');
const SQUARE_BRACKET_OPEN_RE = /\[(?:[<>]?[Ii][Mm][Gg])?\[/y;

// SugarCube's `Patterns.space` and `Patterns.notSpace`: JavaScript's `\s` plus U+180E, which
// `\s` no longer matches.
const SPACE_RE = /[\s\u180e]/g;
const NOT_SPACE_RE = /[^\s\u180e]/g;
const VARIABLE_RE = /^[$_][$A-Z_a-z][$0-9A-Z_a-z]*/;
const SETTINGS_OR_SETUP_RE = /^(?:settings|setup)[.[]/;
const IMAGE_MARKUP_CHARS = '<>IiMmGg';

/**
 * Macros that SugarCube doesn't split into arguments (`skipArgs` in 2.37.3), with their child
 * tags that do the same: `<<elseif>>` and `<<else>>` of `<<if>>`, and `<<optionsfrom>>` of
 * `<<cycle>>` and `<<listbox>>`. Their argument text is TwineScript, or for `<<capture>>`,
 * `<<unset>>` and `<<for>>` a syntax of their own; either way its strings are JavaScript strings.
 */
const RAW_ARGUMENT_MACROS: ReadonlySet<string> = new Set([
  'break',
  'capture',
  'continue',
  'done',
  'else',
  'elseif',
  'for',
  'if',
  'nobr',
  'optionsfrom',
  'print',
  '=',
  '-',
  'run',
  'set',
  'silent',
  'silently',
  'stop',
  'switch',
  'unset',
  'waitforaudio',
]);

/**
 * How deep strings inside macro arguments are read for further calls. Stories nest two or three
 * levels; the limit keeps the work linear in the size of the text on any input.
 */
const MAX_STRING_DEPTH = 10;

/**
 * What one reading of a passage carries down into the strings it reads: how deep it is, how much
 * the `<<script>>` closer search has left to read (see `scriptBodyCloser`), how much the
 * reading of link and image markup has (see `readSquareBracketedMarkup`), and how much the reading
 * of HTML start tags and the search for their end tags have (see `htmlTagReader`).
 */
interface ReadContext {
  readonly depth: number;
  readonly passageNames: ReadonlySet<string>;
  readonly budget: { left: number };
  readonly markupBudget: { left: number };
  readonly tagBudget: { left: number };
}

/**
 * A context for reading `text`: the closer search, the markup reading and the HTML tag reading may
 * each read four times it, plus an allowance.
 */
function readContext(text: string, passageNames: ReadonlySet<string> = new Set()): ReadContext {
  const allowance = (): { left: number } => ({ left: 4 * text.length + 100_000 });
  return { depth: 0, passageNames, budget: allowance(), markupBudget: allowance(), tagBudget: allowance() };
}

function deeper(context: ReadContext): ReadContext {
  return { ...context, depth: context.depth + 1 };
}

/** Index of the first match of a global `re` at or after `from`, or -1. */
function searchFrom(re: RegExp, text: string, from: number): number {
  re.lastIndex = from;
  const m = re.exec(text);
  return m === null ? -1 : m.index;
}

/**
 * Finds the macro tags in text, in order, trying a tag at every `<<` as SugarCube's macro
 * parser does. A tag that doesn't parse is skipped, and the search goes on after its `<<`.
 *
 * Gives the same tags as SugarCube's pattern, without its backtracking: that pattern takes
 * exponential time when no `>>` follows a `<<name`, which a script passage can contain (`1<<n`).
 */
export function findMacroTags(text: string): MacroTag[] {
  return scanTags(text).map((scanned) => scanned.tag);
}

function scanTags(text: string): ScannedTag[] {
  const matchTagAt = tagMatcher(text);
  const tags: ScannedTag[] = [];
  let start = text.indexOf('<<');
  while (start !== -1) {
    const scanned = matchTagAt(start);
    if (scanned === undefined) {
      start = text.indexOf('<<', start + 2);
    } else {
      tags.push(scanned);
      start = text.indexOf('<<', scanned.tag.end);
    }
  }
  return tags;
}

/** A kind of argument part in which a `>>` doesn't end the tag, named by how it opens. */
type ArgumentPartKind = '/*' | '//' | '`' | '"' | "'" | '[';

/** How far an argument part reaches. */
interface ArgumentPartScan {
  /** Index just past the part, or `undefined` if it is never closed. */
  readonly end: number | undefined;
  /**
   * Where the scan stopped: at the part's closing quote, `*` + `/`, line end or `]]`, or where
   * it failed. A part of the same kind that starts inside this one, before this index, ends or
   * fails no earlier.
   */
  readonly stop: number;
}

/**
 * Returns a function that matches a tag at a `<<` in `text`. It must be called for positions in
 * increasing order.
 *
 * The arguments may contain comments, backquoted expressions, quoted strings and link markup,
 * whose `>>` doesn't end the tag. SugarCube's pattern treats such a part as a unit only if a
 * `>>` still follows it, and otherwise as plain characters; `lastClose`, the last `>>` in the
 * text, answers that in constant time. Once a part is read as plain characters, a part of the
 * same kind that starts inside it can't end before `lastClose` either, in this tag or a later
 * one, so it isn't scanned again: `scanFrom` records where each kind may next be scanned. This
 * keeps the search linear. `onWork` is told how many characters each step reads. (Exported for
 * tests; the module is not part of the package's API.)
 */
export function tagMatcher(
  text: string,
  lastClose = text.lastIndexOf('>>'),
  onWork: (characters: number) => void = () => {
    // Work is counted only for callers that ask (tests).
  },
): (start: number) => ScannedTag | undefined {
  const scanFrom = new Map<ArgumentPartKind, number>();
  return (start) => {
    NAME_RE.lastIndex = start + 2;
    const nameMatch = NAME_RE.exec(text);
    if (nameMatch === null) {
      onWork(2);
      return undefined;
    }
    SPACES_RE.lastIndex = NAME_RE.lastIndex;
    SPACES_RE.exec(text);
    const argsStart = SPACES_RE.lastIndex;
    onWork(argsStart - start);

    let innerCall: number | undefined;
    let pos = argsStart;
    while (pos <= lastClose) {
      if (text.startsWith('>>', pos)) {
        const tag = { name: nameMatch[0], args: text.slice(argsStart, pos), start, end: pos + 2 };
        return { tag, innerCall };
      }
      const kind = argumentPartKindAt(text, pos);
      const from = kind === undefined ? undefined : scanFrom.get(kind);
      if (kind !== undefined && (from === undefined || pos >= from)) {
        const part = scanArgumentPart(text, pos, kind);
        onWork(part.stop - pos);
        if (part.end !== undefined && part.end <= lastClose) {
          pos = part.end;
          continue;
        }
        scanFrom.set(kind, part.stop);
      }
      if (innerCall === undefined && startsPassageLinkCall(text, pos)) {
        innerCall = pos;
      }
      onWork(1);
      pos += 1;
    }
    return undefined;
  };
}

/** Whether a `<<link`, `<<button` or `<<goto` tag, and not a longer macro name, starts at `pos`. */
function startsPassageLinkCall(text: string, pos: number): boolean {
  if (!text.startsWith('<<', pos)) {
    return false;
  }
  NAME_RE.lastIndex = pos + 2;
  const name = NAME_RE.exec(text)?.[0];
  return name !== undefined && isPassageLinkMacro(name);
}

/** The kind of argument part that opens at `pos`, if one does. */
function argumentPartKindAt(text: string, pos: number): ArgumentPartKind | undefined {
  const ch = text[pos];
  switch (ch) {
    case '/': {
      const next = text[pos + 1];
      return next === '*' ? '/*' : next === '/' ? '//' : undefined;
    }
    case '`':
    case '"':
    case "'":
    case '[':
      return ch;
    default:
      return undefined;
  }
}

function scanArgumentPart(text: string, pos: number, kind: ArgumentPartKind): ArgumentPartScan {
  switch (kind) {
    case '/*': {
      const close = text.indexOf('*/', pos + 2);
      return close === -1 ? { end: undefined, stop: text.length } : { end: close + 2, stop: close };
    }
    case '//': {
      // `//.*\n`: the comment must end at a line feed, not at any other line terminator.
      const lineEnd = searchFrom(LINE_TERMINATOR_RE, text, pos + 2);
      if (lineEnd === -1) {
        return { end: undefined, stop: text.length };
      }
      return { end: text[lineEnd] === '\n' ? lineEnd + 1 : undefined, stop: lineEnd };
    }
    case '`':
    case '"':
    case "'":
      return scanQuoted(text, pos, kind);
    case '[':
      return scanSquareBracketed(text, pos);
    default: {
      const _exhaustive: never = kind;
      throw new Error(`unhandled argument part: ${String(_exhaustive)}`);
    }
  }
}

/** A quoted part of a tag: a backslash escapes any character except a line terminator. */
function scanQuoted(text: string, pos: number, quote: string): ArgumentPartScan {
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === quote) {
      return { end: i + 1, stop: i };
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined || isLineTerminator(next)) {
        return { end: undefined, stop: i };
      }
      i += 2;
    } else {
      i += 1;
    }
  }
  return { end: undefined, stop: text.length };
}

/** Link or image markup in a tag: up to the first `]]` on the same line, plus any further `]`. */
function scanSquareBracketed(text: string, pos: number): ArgumentPartScan {
  SQUARE_BRACKET_OPEN_RE.lastIndex = pos;
  if (!SQUARE_BRACKET_OPEN_RE.test(text)) {
    return { end: undefined, stop: pos + 1 };
  }
  for (let i = SQUARE_BRACKET_OPEN_RE.lastIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      return { end: undefined, stop: i };
    }
    if (ch === ']' && text[i + 1] === ']') {
      let end = i + 2;
      while (text[end] === ']') {
        end += 1;
      }
      return { end, stop: i };
    }
  }
  return { end: undefined, stop: text.length };
}

/**
 * Splits a tag's argument text into arguments, as SugarCube's `parseArgs` does. Returns
 * `undefined` where SugarCube throws while splitting the text or reading a string, so the macro
 * call does nothing. (SugarCube also parses link markup a second time and rejects some that it
 * split without trouble, such as `[["x]]`; that is still returned as markup here.)
 */
export function parseMacroArgs(raw: string): MacroArg[] | undefined {
  return lexMacroArgs(raw)?.map(argValue);
}

function lexMacroArgs(raw: string): LexedArg[] | undefined {
  const args: LexedArg[] = [];
  let pos = searchFrom(NOT_SPACE_RE, raw, 0);
  while (pos !== -1) {
    const lexed = lexArgument(raw, pos);
    if (lexed === undefined) {
      return undefined;
    }
    args.push(lexed.arg);
    pos = searchFrom(NOT_SPACE_RE, raw, lexed.end);
  }
  return args;
}

function lexArgument(raw: string, pos: number): { arg: LexedArg; end: number } | undefined {
  const first = raw[pos];
  switch (first) {
    case '`': {
      const end = slurpQuote(raw, pos + 1, '`');
      return end === undefined ? undefined : { arg: { kind: 'expression', code: raw.slice(pos + 1, end - 1) }, end };
    }
    case '"':
    case "'": {
      const end = slurpQuote(raw, pos + 1, first);
      if (end === undefined) {
        return undefined;
      }
      const value = evalStringLiteral(raw.slice(pos, end));
      return value === undefined ? undefined : { arg: { kind: 'string', value }, end };
    }
    case '[': {
      const end = lexSquareBracketed(raw, pos + 1);
      return end === undefined ? undefined : { arg: { kind: 'markup', text: raw.slice(pos, end) }, end };
    }
    default: {
      const space = searchFrom(SPACE_RE, raw, pos + 1);
      const end = space === -1 ? raw.length : space;
      return { arg: { kind: 'word', text: raw.slice(pos, end) }, end };
    }
  }
}

/**
 * Reads a quoted argument from just after its opening quote. A newline, or a backslash before a
 * newline, ends it unterminated. Returns the index after the closing quote.
 */
function slurpQuote(raw: string, from: number, endQuote: string): number | undefined {
  let i = from;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === endQuote) {
      return i + 1;
    }
    if (ch === '\n') {
      return undefined;
    }
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined || next === '\n') {
        return undefined;
      }
      i += 2;
    } else {
      i += 1;
    }
  }
  return undefined;
}

/**
 * Reads link or image markup from just after its first `[`, counting nested brackets.
 * Returns the index after the closing `]]`.
 */
function lexSquareBracketed(raw: string, from: number): number | undefined {
  let i = from;
  while (i < raw.length && IMAGE_MARKUP_CHARS.includes(raw.charAt(i))) {
    i += 1;
  }
  if (raw[i] !== '[') {
    return undefined;
  }
  i += 1;
  let depth = 2;
  while (i < raw.length) {
    const ch = raw[i];
    i += 1;
    switch (ch) {
      case '\\': {
        const next = raw[i];
        if (next === undefined || next === '\n') {
          return undefined;
        }
        i += 1;
        break;
      }
      case '\n':
        return undefined;
      case '[':
        depth += 1;
        break;
      case ']':
        depth -= 1;
        if (depth < 0) {
          return undefined;
        }
        if (depth === 1 && raw[i] === ']') {
          return i + 1;
        }
        break;
      default:
        break;
    }
  }
  return undefined;
}

/** An argument's value, following SugarCube's conversions. */
function argValue(arg: LexedArg): MacroArg {
  switch (arg.kind) {
    case 'string':
      return { type: 'string', value: arg.value };
    case 'expression':
      // Its value is known only in play.
      return { type: 'other' };
    case 'markup':
      return { type: 'markup' };
    case 'word':
      return bareWord(arg.text);
    default: {
      const _exhaustive: never = arg;
      throw new Error(`unhandled macro argument: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** A bare word's value, following SugarCube's conversions. */
function bareWord(word: string): MacroArg {
  if (VARIABLE_RE.test(word) || SETTINGS_OR_SETUP_RE.test(word)) {
    return { type: 'other' };
  }
  switch (word) {
    case 'null':
      return { type: 'null' };
    case 'undefined':
    case 'true':
    case 'false':
      return { type: 'other' };
    case 'NaN':
      return { type: 'number', value: NaN };
    default: {
      const value = Number(word);
      return Number.isNaN(value) ? { type: 'string', value: word } : { type: 'number', value };
    }
  }
}

/** The passage name an argument gives, if it can be known without playing the story. */
function passageName(arg: MacroArg): string | undefined {
  switch (arg.type) {
    case 'string':
      // A template literal's `${…}` makes the name known only in play.
      return arg.value.includes(SUBSTITUTION) ? undefined : arg.value;
    case 'number':
      // SugarCube looks a number up as a passage name by its string form.
      return String(arg.value);
    case 'markup':
    // Markup names its passage in `[[…]]`, which the link check reads on its own.
    case 'null':
    case 'other':
      return undefined;
    default: {
      const _exhaustive: never = arg;
      throw new Error(`unhandled macro argument: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/**
 * The argument that names the passage in a `<<link>>`, `<<button>>` or `<<goto>>` call:
 * - `<<link linkText [passageName]>>` and `<<button linkText [passageName]>>`, unless the first
 *   argument is link or image markup, which then names the passage itself and any further
 *   argument is ignored;
 * - `<<goto passageName>>`.
 *
 * In text built from a template literal, a bare word with a `${…}` in it may become several
 * words in play, so no argument after it is known.
 */
function passageArgument(macro: PassageLinkMacro, lexed: readonly LexedArg[]): MacroArg | undefined {
  const index = macro === 'goto' ? 0 : 1;
  if (lexed.slice(0, index + 1).some((arg) => arg.kind === 'word' && arg.text.includes(SUBSTITUTION))) {
    return undefined;
  }
  const args = lexed.map(argValue);
  switch (macro) {
    case 'link':
    case 'button': {
      const [label, passage] = args;
      // A `null` label makes SugarCube throw, as it reads `null` as markup.
      return label === undefined || label.type === 'markup' || label.type === 'null' ? undefined : passage;
    }
    case 'goto':
      return args[0];
    default: {
      const _exhaustive: never = macro;
      throw new Error(`unhandled macro: ${String(_exhaustive)}`);
    }
  }
}

function isPassageLinkMacro(name: string): name is PassageLinkMacro {
  return name === 'goto' || name === 'link' || name === 'button';
}

/** The passage a `<<link>>`, `<<button>>` or `<<goto>>` tag names itself, if it can be known before play. */
function ownPassageLink(tag: MacroTag, lexed: readonly LexedArg[]): PassageLink | undefined {
  if (!isPassageLinkMacro(tag.name)) {
    return undefined;
  }
  const arg = passageArgument(tag.name, lexed);
  const passage = arg === undefined ? undefined : passageName(arg);
  return passage === undefined ? undefined : { via: tag.name, passage };
}

/**
 * The passage a link's destination names. SugarCube evaluates a destination that no passage is
 * named by, and a quoted string gives its value (`[[Go|"Room"]]`), unless that is blank.
 */
function linkDestination(link: string, passageNames: ReadonlySet<string>): string {
  if (passageNames.has(link)) return link;
  const value = evalStringLiteral(link);
  return value === undefined || value.trim() === '' ? link : value;
}

/**
 * The passage that link markup from `start` in `text` names, and where the markup ends, or
 * `undefined` where SugarCube rejects the markup. Image markup names the passage of its link
 * component (`[img[pic.png][Room]]`), which SugarCube goes to on a click, and none without one.
 * Markup with a template literal's `${…}` in it names none: its passage is known only in play.
 */
function linkMarkupAt(
  text: string,
  start: number,
  passageNames: ReadonlySet<string>,
  budget?: { left: number },
): { link: PassageLink | undefined; label: string | undefined; end: number } | undefined {
  const markup = readSquareBracketedMarkup(text, start, budget);
  if (markup === undefined) {
    return undefined;
  }
  const passage = text.slice(start, markup.end).includes(SUBSTITUTION) ? undefined : markup.link;
  return {
    link: passage === undefined ? undefined : { via: 'markup', passage: linkDestination(passage, passageNames) },
    label: markup.label,
    end: markup.end,
  };
}

/** The passage that a link markup argument names, if SugarCube reads the whole argument as markup. */
function markupArgumentLinks(raw: string, passageNames: ReadonlySet<string>): PassageLink[] {
  const markup = linkMarkupAt(raw, 0, passageNames);
  return markup?.link === undefined || markup.end !== raw.length ? [] : [markup.link];
}

/**
 * The passages a tag names: its own, if it is a `<<link>>`, `<<button>>` or `<<goto>>` call, then those of its
 * link markup arguments (`<<button [[Go|Room]]>>`), and those of the links and calls inside the
 * strings of its arguments, which the macro may print or pass on
 * (`<<set _out to '<<link "Go" "Room">><</link>>'>>`). The arguments of the macros SugarCube
 * doesn't split are read as JavaScript; in others, a backquoted expression is.
 */
function tagPassageLinks(tag: MacroTag, context: ReadContext): PassageLink[] {
  if (RAW_ARGUMENT_MACROS.has(tag.name)) {
    return javaScriptPassageLinks(tag.args, context, 'strict');
  }
  const lexed = lexMacroArgs(tag.args);
  if (lexed === undefined) {
    // SugarCube throws, so the call does nothing.
    return [];
  }
  const own = ownPassageLink(tag, lexed);
  const inner = lexed.flatMap((arg): PassageLink[] => {
    switch (arg.kind) {
      case 'string':
        return markupPassageLinks(arg.value, deeper(context));
      case 'expression':
        return javaScriptPassageLinks(arg.code, context, 'strict');
      case 'markup':
        return markupArgumentLinks(arg.text, context.passageNames);
      case 'word':
        return [];
      default: {
        const _exhaustive: never = arg;
        throw new Error(`unhandled macro argument: ${JSON.stringify(_exhaustive)}`);
      }
    }
  });
  return own === undefined ? inner : [own, ...inner];
}

/**
 * The passage named by a `<<link>>`, `<<button>>` or `<<goto>>` that appears unquoted inside another tag's
 * arguments, at `start`. SugarCube never sees such an outer "tag" when its `<<` lies in text it
 * reads as something else, such as verbatim text (`{{{<<if}}}`); the call inside it then runs.
 * The call ends where the outer tag ends.
 */
function innerPassageLink(
  matchTagAt: (start: number) => ScannedTag | undefined,
  start: number,
): PassageLink | undefined {
  const inner = matchTagAt(start)?.tag;
  const lexed = inner === undefined ? undefined : lexMacroArgs(inner.args);
  return inner === undefined || lexed === undefined ? undefined : ownPassageLink(inner, lexed);
}

// Where link or image markup, a comment, a `<script>` element, another HTML start tag or italics can
// start, as SugarCube's parsers match them: the markup whose text is read apart from the walk. `//`
// is here only because it comes first, as in SugarCube: `//*` is italics.
const REGION_OPEN_RE = /\[\[[^[]|\[[<>]?[Ii][Mm][Gg]\[|\/\/|\/\*|\/%|<!--|<[Ss][Cc][Rr][Ii][Pp][Tt]|<[A-Za-z]/g;
const HAS_TAG_OPEN_RE = /<[A-Za-z]/;
const HAS_IMAGE_OPEN_RE = /\[[<>]?[Ii][Mm][Gg]\[/;
type RegionKind = 'markup' | '//' | CommentKind | 'script' | 'tag';

function regionKind(opener: string): RegionKind {
  if (opener.startsWith('[')) {
    return 'markup';
  }
  switch (opener) {
    case '//':
    case '/*':
    case '/%':
    case '<!--':
      return opener;
    default:
      // `<script`, or `<` and the first letter of another tag name.
      return opener.length === 2 ? 'tag' : 'script';
  }
}

// SugarCube's `Patterns.htmlTagName`: an element name, or a custom element name.
const CUSTOM_ELEMENT_NAME_CHAR = String.raw`(?:[\-.0-9A-Z_a-z\xB7\xC0-\xD6\xD8-\xF6\xF8-\u037D\u037F-\u1FFF\u200C\u200D\u203F\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]|[\uD800-\uDB7F][\uDC00-\uDFFF])`;
const CUSTOM_ELEMENT_NAME_RE = new RegExp(`[A-Za-z]${CUSTOM_ELEMENT_NAME_CHAR}*`, 'y');
const ORDINARY_TAG_NAME_RE = /[A-Za-z][0-9A-Za-z]*/y;

/**
 * SugarCube's greedy custom name when it contains a hyphen, otherwise its ASCII name alternative.
 * Read the character run once rather than retrying every division around a hyphen on a failed end tag.
 */
function htmlTagNameAt(text: string, start: number): string | undefined {
  CUSTOM_ELEMENT_NAME_RE.lastIndex = start;
  const custom = CUSTOM_ELEMENT_NAME_RE.exec(text)?.[0];
  if (custom === undefined || custom.includes('-')) return custom;
  ORDINARY_TAG_NAME_RE.lastIndex = start;
  return ORDINARY_TAG_NAME_RE.exec(text)?.[0];
}

/** ECMAScript's non-Unicode ignoreCase canonicalization of one UTF-16 code unit. */
function endTagCase(ch: string): string {
  const upper = ch.toUpperCase();
  return upper.length !== 1 || (ch.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) ? ch : upper;
}

/** SugarCube interpolates the name into a non-Unicode regex: only periods have special meaning. */
function matchesEndTagName(text: string, from: number, name: string): boolean {
  if (from + name.length > text.length) return false;
  for (let i = 0; i < name.length; i++) {
    const expected = name.charAt(i);
    const actual = text.charAt(from + i);
    if (expected === '.') {
      if (isLineTerminator(actual)) return false;
    } else if (expected !== actual && expected !== endTagCase(actual)) {
      return false;
    }
  }
  return true;
}

/**
 * The end tag at `start`, if one is there: `</`, a tag name and optional white space before `>`, the terminator
 * SugarCube's `htmlTag` parser looks for after a start tag. Its name is given in lower case, as the parser matches it.
 */
export function htmlEndTagAt(text: string, start: number): { readonly name: string; readonly end: number } | undefined {
  if (!text.startsWith('</', start)) return undefined;
  const name = htmlTagNameAt(text, start + 2);
  if (name === undefined) return undefined;
  TAG_SPACES_RE.lastIndex = start + 2 + name.length;
  TAG_SPACES_RE.exec(text);
  const end = TAG_SPACES_RE.lastIndex;
  return text[end] === '>' ? { name: name.toLowerCase(), end: end + 1 } : undefined;
}

// The parts of SugarCube's `htmlTag` pattern after the name: an attribute name, and an unquoted value.
const ATTRIBUTE_NAME_RE = /[^\u0000-\u001F\u007F-\u009F\s"'>/=]+/y;
const UNQUOTED_VALUE_RE = /[^\s"'=<>`]+/y;
const TAG_SPACES_RE = /\s*/y;
/**
 * The openers of the parsers SugarCube tries before `htmlTag` where a start tag can be: `<html>`
 * (`verbatimHtml`), `<nowiki>` (`verbatimText`), and `<style` and `<svg` (`styleTag` and `svgTag`,
 * which go on to the next `>`).
 */
const OTHER_TAG_OPENER_RE = /<(?:[Hh][Tt][Mm][Ll]>|[Nn][Oo][Ww][Ii][Kk][Ii]>|[Ss][Tt][Yy][Ll][Ee]|[Ss][Vv][Gg])/y;

/**
 * Whether the start tag of an element that SugarCube reads with a parser of its own, rather than `htmlTag`, may start
 * at `start`: `<html>`, `<nowiki>`, `<style` or `<svg`.
 */
function startsOwnElement(text: string, start: number): boolean {
  OTHER_TAG_OPENER_RE.lastIndex = start;
  return OTHER_TAG_OPENER_RE.test(text);
}
/** The `htmlTag` parser's `mediaTags`: a `data-passage` on them names a media passage, not a link. */
const MEDIA_TAGS: ReadonlySet<string> = new Set(['img', 'source', 'track', 'video']);
/** The `htmlTag` parser's `voidTags`, which need no end tag. */
const VOID_TAGS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'keygen',
  'link',
  'menuitem',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** An HTML start tag that SugarCube's `htmlTag` parser matches: its tag name as written, and where it ends. */
interface HtmlStartTag {
  readonly name: string;
  readonly end: number;
}

/**
 * An HTML start tag as SugarCube's `htmlTag` parser reads it: its name in lower case, where it ends, and whether it
 * opens an element that an end tag closes (one not void and not written with `/>`).
 */
interface HtmlStartTagRead {
  readonly name: string;
  readonly end: number;
  readonly container: boolean;
}

/**
 * The start tag that SugarCube's `htmlTag` pattern matches at `start` in `text`, if it does (see `htmlStartTagAt`).
 * `spend` is told how many characters were read.
 */
function readHtmlStartTag(
  text: string,
  start: number,
  spend: (characters: number) => void,
): HtmlStartTagRead | undefined {
  const tag = htmlStartTagAt(text, start, spend);
  if (tag === undefined) return undefined;
  const name = tag.name.toLowerCase();
  return { name, end: tag.end, container: !VOID_TAGS.has(name) && !text.startsWith('/>', tag.end - 2) };
}

/**
 * The start tag that SugarCube's `htmlTag` pattern matches at `start` in `text`, if it does:
 * `<` and a tag name, then attributes, each after white space, with an optional value (`=` and a
 * double- or single-quoted string, or an unquoted one), then optional white space, an optional
 * `/` and `>`. The pattern can only match one way, so it is read in one pass. `spend` is told how
 * many characters were read.
 */
function htmlStartTagAt(text: string, start: number, spend: (characters: number) => void): HtmlStartTag | undefined {
  const name = htmlTagNameAt(text, start + 1);
  if (name === undefined) return undefined;
  // How far the reading has looked.
  let reach = start + 1 + name.length;
  const sticky = (re: RegExp, at: number): number => {
    re.lastIndex = at;
    const end = re.exec(text) === null ? at : re.lastIndex;
    reach = Math.max(reach, end);
    return end;
  };
  const scanned = (end: number | undefined): HtmlStartTag | undefined => {
    spend(Math.max(reach, end ?? 0) - start);
    return end === undefined ? undefined : { name, end };
  };
  for (let pos = reach; ;) {
    const spaced = sticky(TAG_SPACES_RE, pos);
    if (text[spaced] === '>') return scanned(spaced + 1);
    if (text.startsWith('/>', spaced)) return scanned(spaced + 2);
    const nameEnd = sticky(ATTRIBUTE_NAME_RE, spaced);
    if (spaced === pos || nameEnd === spaced) return scanned(undefined);
    pos = nameEnd;
    const equals = sticky(TAG_SPACES_RE, pos);
    if (text[equals] !== '=') continue;
    const valueStart = sticky(TAG_SPACES_RE, equals + 1);
    const quote = text[valueStart];
    const quoted = quote === '"' || quote === "'";
    const valueEnd = quoted ? text.indexOf(quote, valueStart + 1) + 1 : sticky(UNQUOTED_VALUE_RE, valueStart);
    if (valueEnd <= valueStart) {
      // No closing quote, or no value: the `=` can start nothing the pattern allows.
      reach = quoted ? text.length : reach;
      return scanned(undefined);
    }
    pos = valueEnd;
  }
}

/**
 * Returns a function that reads the HTML start tag at a position the walk reaches, as SugarCube's
 * `htmlTag` parser reads it, giving where the walk goes on and the passage that the element's
 * `data-passage` attribute names, if it names one. Positions must come in increasing order. All
 * start tags read, and all end tag searches, in one reading of a passage stop once they have read
 * four times as many characters as the passage has, plus an allowance (`budget`, see
 * `readContext`); on input built to make them read more, the start tags after that are read as
 * markup. That keeps the time linear.
 */
function htmlTagReader(
  text: string,
  passageNames: ReadonlySet<string>,
  budget: { left: number },
): (start: number) => {
  readonly link: PassageLink | undefined;
  readonly end: number;
  readonly tag: HtmlStartTagRead | undefined;
} {
  const spend = (characters: number): void => {
    budget.left -= characters;
  };
  // For each tag name, where the last search for its end tag found it (-1: none).
  const endTags = new Map<string, number>();
  const hasEndTag = (name: string, from: number): boolean => {
    const known = endTags.get(name);
    if (known === -1 || (known !== undefined && known >= from)) return known !== -1;
    // SugarCube uses the name as a regex: periods in custom names are wildcards. Keep that behavior, but
    // charge each possible name match BEFORE running it; an unanchored regex hides quadratic trial work.
    // Match directly rather than compiling an arbitrarily large regex from a long name.
    const folded = name.split('').map(endTagCase).join('');
    let found = -1;
    for (let pos = from; budget.left >= 0;) {
      const candidate = text.indexOf('</', pos);
      spend((candidate === -1 ? text.length : candidate) - pos + name.length + 2);
      if (candidate === -1 || budget.left < 0) break;
      if (matchesEndTagName(text, candidate + 2, folded)) {
        const nameEnd = candidate + 2 + name.length;
        TAG_SPACES_RE.lastIndex = nameEnd;
        TAG_SPACES_RE.exec(text);
        spend(TAG_SPACES_RE.lastIndex - nameEnd);
        if (text[TAG_SPACES_RE.lastIndex] === '>') {
          found = candidate;
          break;
        }
      }
      pos = candidate + 2;
    }
    endTags.set(name, found);
    return found !== -1;
  };
  return (start) => {
    const tag = budget.left < 0 || startsOwnElement(text, start) ? undefined : readHtmlStartTag(text, start, spend);
    if (tag === undefined) {
      // Not a start tag `htmlTag` reads: read on as markup.
      return { link: undefined, end: start + 1, tag: undefined };
    }
    const { name } = tag;
    const markup = text.slice(start, tag.end);
    const passage =
      MEDIA_TAGS.has(name) || (tag.container && !hasEndTag(name, start))
        ? undefined
        : dataPassage(markup, passageNames);
    return { link: passage === undefined ? undefined : { via: 'data-passage', passage }, end: tag.end, tag };
  };
}

/**
 * The passage that the `data-passage` attribute of the element a start tag (`markup`) makes
 * names, as SugarCube's `htmlTag` parser follows it: none when the element has no such attribute,
 * also has an `href` (an error), or its value is empty, and none known before play when an
 * attribute directive (`@name` or `sc-eval:name`) sets `data-passage` from an expression. A
 * directive that sets `href` or `data-setter` is an error, so it names none either.
 */
function dataPassage(markup: string, passageNames: ReadonlySet<string>): string | undefined {
  // An attribute name is never written with character references, so one without this text has none.
  if (!/data-passage/i.test(markup)) return undefined;
  const attributes = wikifiedElementAttributes(markup);
  const value = attributes?.get('data-passage');
  if (attributes === undefined || value === undefined || attributes.has('href')) return undefined;
  const directed = [...attributes.keys()].map((name) =>
    name.startsWith('@') ? name.slice(1) : name.startsWith('sc-eval:') ? name.slice(8) : undefined,
  );
  if (directed.some((name) => name === 'data-passage' || name === 'href' || name === 'data-setter')) return undefined;
  const passage = linkDestination(value, passageNames);
  return passage === '' ? undefined : passage;
}

// SugarCube's `(?:.|\n)*?` doesn't cross the other line terminators.
const SCRIPT_CLOSE_RE = /<\/[Ss][Cc][Rr][Ii][Pp][Tt]>|[\r\u2028\u2029]/g;
const COMMENT_CLOSE_RES: Readonly<Record<CommentKind, RegExp>> = {
  '/*': /\*\/|[\r\u2028\u2029]/g,
  '/%': /%\/|[\r\u2028\u2029]/g,
  '<!--': /-->|[\r\u2028\u2029]/g,
};
type CommentKind = '/*' | '/%' | '<!--';

/**
 * Returns a function that finds where a comment that opens at `start` ends, as SugarCube's
 * `commentByBlock` parser reads it, or `undefined` if it isn't closed. Calls of one kind must come
 * in increasing order: a search that fails stops at a line terminator or the end, and a later one
 * of the same kind that starts before that stop fails too, so it isn't made.
 */
function commentReader(text: string): (kind: CommentKind, start: number) => number | undefined {
  const findCloser = closerReader(text, COMMENT_CLOSE_RES);
  return (kind, start) => findCloser(kind, start + kind.length)?.end;
}

/**
 * Returns a function that finds the closer of a kind from a position, with that kind's pattern in `res`: the closer
 * or a line terminator it may not cross (a match of one character), as SugarCube's `(?:.|\n)*?` stops. Calls of one
 * kind must come in increasing order: a search that fails stops at a line terminator or the end, and a later one of
 * the same kind that starts before that stop fails too, so it isn't made. So all searches take linear time.
 */
function closerReader<K extends string>(
  text: string,
  res: Readonly<Record<K, RegExp>>,
): (kind: K, from: number) => { readonly start: number; readonly end: number } | undefined {
  const failedUntil = new Map<K, number>();
  return (kind, from) => {
    if (from < (failedUntil.get(kind) ?? -1)) {
      return undefined;
    }
    const re = res[kind];
    re.lastIndex = from;
    const m = re.exec(text);
    if (m !== null && m[0].length > 1) {
      return { start: m.index, end: m.index + m[0].length };
    }
    failedUntil.set(kind, m === null ? text.length : m.index);
    return undefined;
  };
}

/** The elements SugarCube reads with parsers of their own: `styleTag`, `svgTag`, `verbatimHtml`, `verbatimText`. */
type OwnElementKind = 'style' | 'svg' | 'html' | 'nowiki';

/**
 * An element SugarCube reads with a parser of its own, at a `<` where `startsOwnElement` holds: where its opener ends,
 * and, when the parser finds its end, where its content lies and where it ends. Without an end, SugarCube drops the
 * opener and reads on after it.
 */
export interface OwnElement {
  readonly kind: OwnElementKind;
  readonly openerEnd: number;
  readonly closed: { readonly contentEnd: number; readonly end: number } | undefined;
}

// What SugarCube's `(?:.|\n)` doesn't match: the line terminators other than a line feed.
const BODY_STOPS = `[\\r${String.fromCharCode(0x2028, 0x2029)}]`;
const OWN_CLOSE_RES: Readonly<Record<'style' | 'html' | 'nowiki', RegExp>> = {
  style: new RegExp(`<\\/[Ss][Tt][Yy][Ll][Ee]>|${BODY_STOPS}`, 'g'),
  html: new RegExp(`<\\/[Hh][Tt][Mm][Ll]>|${BODY_STOPS}`, 'g'),
  nowiki: new RegExp(`<\\/[Nn][Oo][Ww][Ii][Kk][Ii]>|${BODY_STOPS}`, 'g'),
};
// The tags `svgTag` counts to find the end of an `<svg>` element, without their `[^>]*>`, which is found apart.
const SVG_TAG_START_RE = /<\/?[Ss][Vv][Gg]/g;

/**
 * Returns a function that reads the element SugarCube reads with a parser of its own at `start`, as that parser reads
 * it, or gives `undefined` where its pattern doesn't match (an `<svg` or `<style` with no `>` after it). Positions
 * must come in increasing order. All readings take linear time: openers' `>` and closers are searched forward, and
 * the ends of `<svg>` elements are worked out once, from the depth after each `<svg` or `</svg` tag.
 */
function ownElementReader(text: string): (start: number) => OwnElement | undefined {
  const findCloser = closerReader(text, OWN_CLOSE_RES);
  // The first `>` at or after the last `<style` read.
  let angle = text.indexOf('>');
  let readSvgElement: ((start: number) => OwnElement | undefined) | undefined;
  return (start) => {
    // As SugarCube's patterns, with no end to the tag name: `<svg-icon>` and `<styles>` are read by these parsers too.
    if (startsWithFolded(text, start, '<svg')) {
      readSvgElement ??= svgElementsOf(text);
      return readSvgElement(start);
    }
    const kind = startsWithFolded(text, start, '<style')
      ? 'style'
      : startsWithFolded(text, start, '<html>')
        ? 'html'
        : 'nowiki';
    if (kind === 'style' && angle !== -1 && angle < start) angle = text.indexOf('>', start);
    // `<html>` and `<nowiki>` end at their fixed `>`; `<style` runs to the next.
    const gt = kind === 'style' ? angle : start + (kind === 'html' ? 5 : 7);
    if (gt === -1) return undefined;
    const closer = findCloser(kind, gt + 1);
    return {
      kind,
      openerEnd: gt + 1,
      closed: closer === undefined ? undefined : { contentEnd: closer.start, end: closer.end },
    };
  };
}

/** Whether `text` has `prefix` at `start`, ignoring the case of ASCII letters. */
function startsWithFolded(text: string, start: number, prefix: string): boolean {
  return text.slice(start, start + prefix.length).toLowerCase() === prefix;
}

/**
 * The `<svg>` elements SugarCube's `svgTag` parser could read, given as a function of where their opener starts (the
 * starts come in increasing order). For an opener the wikifier matched (`<svg[^>]*>`), the parser searches the tags
 * `<(\/?)svg[^>]*>` from the opener on, each after the end of the one before, and the element ends just past the first
 * `</svg…>` tag after which as many `</svg` tags as `<svg` tags have been found, counting the opener; it is not
 * closed when there is none. The tags found from an opener are those found from any other tag of that search, but not
 * those found from the start of the text: a `<svg` in a comment the wikifier skips has a `>` of its own only far on,
 * and the search from the start of the text runs over the opener after it.
 *
 * So the element of each `<svg` tag is worked out as if the search started there. Every tag points to the tag a search
 * goes on with after its end, which makes a forest, and the element of a tag ends at the nearest tag on the way to a
 * root after which the tags closed equal the tags opened. One walk of the forest finds all of them: linear time, in
 * arrays of numbers, which keep the time per tag the same however many tags there are.
 */
function svgElementsOf(text: string): (start: number) => OwnElement | undefined {
  // Every `<svg` and `</svg` in the text with a `>` after it: where it starts, where its `[^>]*>` ends, and +1 or -1.
  const starts: number[] = [];
  const ends: number[] = [];
  const steps: number[] = [];
  let angle = -1;
  SVG_TAG_START_RE.lastIndex = 0;
  for (let m = SVG_TAG_START_RE.exec(text); m !== null; m = SVG_TAG_START_RE.exec(text)) {
    if (angle < m.index) angle = text.indexOf('>', m.index);
    // No `>` after this one: no tag from here on matches.
    if (angle === -1) break;
    starts.push(m.index);
    ends.push(angle + 1);
    steps.push(m[0].length === 4 ? 1 : -1);
  }
  const count = starts.length;
  // follower[k]: the tag a search goes on with after tag k (-1: none). Tags end in order, so one pass finds them all.
  const follower = new Int32Array(count).fill(-1);
  for (let k = 0, j = 0; k < count; k++) {
    j = Math.max(j, k + 1);
    while (j < count && (starts[j] ?? 0) < (ends[k] ?? 0)) j++;
    if (j < count) follower[k] = j;
  }
  // balance[k]: opening minus closing tags from tag k on its way to a root, tag k included.
  const balance = new Int32Array(count);
  for (let k = count - 1; k >= 0; k--) {
    const next = follower[k] ?? -1;
    balance[k] = (steps[k] ?? 0) + (next === -1 ? 0 : (balance[next] ?? 0));
  }
  // The tags that go on with a tag, as a linked list.
  const firstChild = new Int32Array(count).fill(-1);
  const nextSibling = new Int32Array(count).fill(-1);
  for (let k = count - 1; k >= 0; k--) {
    const parent = follower[k] ?? -1;
    if (parent !== -1) {
      nextSibling[k] = firstChild[parent] ?? -1;
      firstChild[parent] = k;
    }
  }
  // closer[k]: for an opener, the tag that ends its element (-1: none). Arrays of numbers, indexed by tag or by balance,
  // take the place of maps and of an object per element: at hundreds of thousands of nested tags those cost more in
  // memory and collection than the walk itself, and the time grew faster than the size.
  const closer = new Int32Array(count).fill(-1);
  // The way from a root to the tag being visited, and how long it is.
  const path = new Int32Array(count);
  let depth = 0;
  // For each balance (offset by `count`, which no balance goes below), the place on the way of the nearest tag with that
  // balance (-1: before the root, where the balance is 0; ABSENT: none); and what a tag's balance pointed to before it.
  const ABSENT = -2;
  const placeOf = new Int32Array(2 * count + 1).fill(ABSENT);
  placeOf[count] = -1;
  const hidden = new Int32Array(count);
  const enter = (k: number): void => {
    path[depth++] = k;
    const slot = (balance[k] ?? 0) + count;
    const above = placeOf[slot] ?? ABSENT;
    if ((steps[k] ?? 0) > 0 && above !== ABSENT) {
      // The balance changes by one at each tag, so the first tag on the way where it is the same again closes the
      // element: the tag on the way before it is the closer.
      closer[k] = path[above + 1] ?? -1;
    }
    hidden[k] = above;
    placeOf[slot] = depth - 1;
  };
  const leave = (k: number): void => {
    placeOf[(balance[k] ?? 0) + count] = hidden[k] ?? ABSENT;
    depth--;
  };
  const cursor = Int32Array.from(firstChild);
  for (let root = 0; root < count; root++) {
    if (follower[root] !== -1) continue;
    enter(root);
    while (depth > 0) {
      const k = path[depth - 1] ?? 0;
      const child = cursor[k] ?? -1;
      if (child === -1) {
        leave(k);
      } else {
        cursor[k] = nextSibling[child] ?? -1;
        enter(child);
      }
    }
  }
  // Positions come in increasing order, so one pass over the tags answers all of them.
  let next = 0;
  return (start) => {
    while (next < count && (starts[next] ?? 0) < start) next++;
    if (next === count || starts[next] !== start) return undefined;
    const end = closer[next] ?? -1;
    return {
      kind: 'svg',
      openerEnd: ends[next] ?? 0,
      closed: end === -1 ? undefined : { contentEnd: starts[end] ?? 0, end: ends[end] ?? 0 },
    };
  };
}

/** Where a `<script>` element's opener ends and its content ends, if it is complete. */
interface ScriptElementScan {
  /** Index just past the opener's `>`, or `undefined` if no `>` follows. */
  readonly openerEnd: number | undefined;
  /** Index of the closing `</script>`, or `undefined` if the element isn't closed. */
  readonly close: number | undefined;
}

/**
 * Returns a function that reads a `<script>` element whose opener starts at a position, as
 * SugarCube's `verbatimScriptTag` parser reads it: the opener up to its `>`, then the content
 * up to the first `</script>`. Calls must come in increasing order; each part of the text is
 * searched once.
 */
function scriptElementReader(text: string): (start: number) => ScriptElementScan {
  let angle = -1;
  let noAngleAfter = Infinity;
  let failedBefore = -1;
  let noCloseAfter = Infinity;
  return (start) => {
    if (start + 7 >= noAngleAfter) {
      return { openerEnd: undefined, close: undefined };
    }
    if (angle < start + 7) {
      angle = text.indexOf('>', start + 7);
      if (angle === -1) {
        noAngleAfter = start + 7;
        return { openerEnd: undefined, close: undefined };
      }
    }
    const openerEnd = angle + 1;
    if (openerEnd < failedBefore || openerEnd >= noCloseAfter) {
      // The content would run into the line terminator where an earlier element failed.
      return { openerEnd, close: undefined };
    }
    SCRIPT_CLOSE_RE.lastIndex = openerEnd;
    const m = SCRIPT_CLOSE_RE.exec(text);
    if (m === null) {
      noCloseAfter = openerEnd;
      return { openerEnd, close: undefined };
    }
    if (m[0].length === 1) {
      failedBefore = m.index;
      return { openerEnd, close: undefined };
    }
    return { openerEnd, close: m.index };
  };
}

/**
 * Returns a function that finds the tag closing the `<<script>>` body that `opener` opens, as
 * SugarCube's `parseBody` finds it: scanning tags from every `<<` after the opener, without
 * skipping anything, for the first `<</script>>` or `<<endscript>>` that isn't matched by a
 * later `<<script>>`. (It doesn't reproduce parseBody's rejection of a closing tag with
 * arguments, nor its resuming inside the arguments of a tag whose name starts with `/` or
 * `end`.)
 *
 * The tags found from the start of the text are those parseBody finds from any opener among
 * them, so for such an opener the answer takes constant time. An opener the walk reached after
 * a comment may not be among them, when a tag that starts in the comment runs over it; then the
 * scan starts at the body and goes on until it finds the closer or reaches a tag of that list,
 * whose answers it then uses. All such scans in one reading of a passage, strings included, stop
 * once they have read four times as many characters as the passage has, plus a fixed allowance
 * (`budget`, see `readContext`); on input built to make them read more, the openers after that
 * are taken as unclosed. That keeps the time linear. (Exported for tests; the module is not part
 * of the package's API.)
 */
export function scriptBodyCloser(text: string, budget: { left: number }): (opener: MacroTag) => MacroTag | undefined {
  const tags = findMacroTags(text);
  const indexByStart = new Map(tags.map((tag, index) => [tag.start, index]));
  const lastClose = text.lastIndexOf('>>');
  const spend = (characters: number): void => {
    budget.left -= characters;
  };
  const step = (tag: MacroTag): number =>
    tag.name === 'script' ? 1 : tag.name === '/script' || tag.name === 'endscript' ? -1 : 0;
  // balance[k]: openers minus closers among the first k tags.
  const balance: number[] = [0];
  tags.forEach((tag, k) => balance.push((balance[k] ?? 0) + step(tag)));
  // firstBelow[k]: the first j > k with balance[j] < balance[k], if any.
  const firstBelow: (number | undefined)[] = [];
  const candidates: number[] = [];
  for (let k = balance.length - 1; k >= 0; k--) {
    const here = balance[k] ?? 0;
    let top = candidates[candidates.length - 1];
    while (top !== undefined && (balance[top] ?? 0) >= here) {
      candidates.pop();
      top = candidates[candidates.length - 1];
    }
    firstBelow[k] = top;
    candidates.push(k);
  }
  /**
   * The closer when `open` bodies are open just before `tags[index]`: each hop to
   * `firstBelow` closes one. `open` is at most one more than the openers scanned to get here.
   */
  const closeFrom = (index: number, open: number): MacroTag | undefined => {
    let k: number | undefined = index;
    for (let left = open; left > 0 && k !== undefined; left--) {
      k = firstBelow[k];
    }
    return k === undefined ? undefined : tags[k - 1];
  };
  return (opener) => {
    const index = indexByStart.get(opener.start);
    if (index !== undefined) {
      return closeFrom(index + 1, 1);
    }
    const matchTagAt = tagMatcher(text, lastClose, spend);
    let open = 1;
    let from = opener.end;
    while (budget.left >= 0) {
      const start = text.indexOf('<<', from);
      spend((start === -1 ? text.length : start) - from);
      if (start === -1) {
        return undefined;
      }
      const known = indexByStart.get(start);
      if (known !== undefined) {
        return closeFrom(known, open);
      }
      const tag = matchTagAt(start)?.tag;
      if (tag === undefined) {
        from = start + 2;
        continue;
      }
      open += step(tag);
      if (open === 0) {
        return tag;
      }
      from = tag.end;
    }
    return undefined;
  };
}

/** Adds `more` to the end of `links`, without spreading, which fails for very long lists. */
function append(links: PassageLink[], more: readonly PassageLink[]): void {
  for (const link of more) {
    links.push(link);
  }
}

/**
 * The passages that link markup (`[[…]]`), `<<link>>`, `<<button>>` and `<<goto>>` calls, and
 * elements with a `data-passage` attribute in passage markup name, in the order they come. Calls
 * whose passage is known only in play (a variable or an expression) are left out. A tag's own
 * passage comes before those that its arguments name, as link markup or inside strings.
 *
 * The markup is walked in order, as SugarCube's wikifier walks it, with a tag tried at each
 * `<<` the walk reaches, and link or image markup read at each `[[` or `[img[`; markup SugarCube
 * rejects is read on from just after its opener, and so is markup after a limit on how much
 * markup a reading may scan, which only input built to take quadratic time reaches (see
 * `readSquareBracketedMarkup`). Image markup names the passage of its link component. Of the wikifier's other
 * parsers, only those whose text holds no link or call are told apart: comments (`/* … *` + `/`,
 * `/% … %/`, `<!-- … -->`), whose links and calls never run, and `<script>` elements and
 * `<<script>>` bodies, which are JavaScript: only the links and calls in their strings are read
 * (see `findJavaScriptPassageLinks`). A `<script>` element is read as jQuery and the browser run
 * it when SugarCube inserts it (see `scriptsJQueryRuns`): a classic script as sloppy-mode code, a
 * `type="module"` script as module code, and one that does not run (a template or JSON `type`, a
 * `src`, a classic script marked `nomodule`) not at all. Any other HTML start tag that SugarCube's
 * `htmlTag` parser matches is read as that parser reads it (see `htmlTagReader`): its text is
 * not markup, and the element the browser makes of it is a link when it has a `data-passage`
 * attribute, no `href`, a non-empty passage known before play, is no media element (`img`,
 * `audio`, `video`, `source`, `track`), and is void or has an end tag later in the text. Its
 * content is read on as markup. Everything else, verbatim text included, is read as markup.
 *
 * Where this differs from SugarCube:
 * - a link whose passage SugarCube evaluates, because no passage has its name, is taken by its
 *   name, `[[Go|$next]]` naming the passage `$next`, unless it is a quoted string, which is taken
 *   by its value only when no passage has the literal name (including quotes);
 * - a link SugarCube takes for a URL, because no passage has its name and it looks like one or
 *   holds a `/`, `.`, `?` or `#`, is still read as naming a passage;
 * - a comment or a `<<script>>` body is skipped whole, even where `parseBody` ends a container
 *   such as `<<if>>` at a closing tag inside it and the rest then runs;
 * - a `[[`, `/*`, `<!--`, `<script` or other start tag inside other markup that holds no call,
 *   such as verbatim text or a `<style>` element, still starts link markup, a comment or an
 *   element, and a start tag of `<html>`, `<nowiki>`, `<style>` or `<svg>` is read as markup, so
 *   an element with a `data-passage` inside an `<svg>` is read as one outside it (SugarCube
 *   follows only an `<a>` there, also one with an `href`);
 * - an element is read as the content of a `div`, wherever it is (SugarCube reads it as the
 *   content of the element the markup is put in), and a `data-passage` whose value is an
 *   expression is taken by its text, as a link's passage is;
 * - a `<<` in such other markup still starts a tag. When that tag runs over a `<<link` or
 *   `<<goto` outside the parts of its arguments that the tag pattern reads as units, that call
 *   is still read (see `innerPassageLink`), even where the tag's arguments would be JavaScript,
 *   as the check always read it. One that such a part covers is lost: a quoted string, or a `//`
 *   part up to a line feed (italics, a URL) when a `>>` follows later; and a `<<script>>` body
 *   the tag runs over is read as markup. The same recovery also reads a call inside a stray tag
 *   that SugarCube does see, and rejects as an unknown macro (`<<Back <<goto R>>`);
 * - a `<<script>>` body's end is found as `parseBody` finds it, except that parseBody rejects a
 *   closing tag with arguments, and resumes inside the arguments of a tag whose name starts with
 *   `/` or `end`;
 * - a `<script>` element is taken to run when the passage is shown, as a classic script in a
 *   browser that supports modules;
 * - the lines of a `<<nobr>>` body, and of every passage when a story sets
 *   `Config.passages.nobr`, are not joined before they are read (see `storyInspect` for passages
 *   tagged `nobr`).
 */
export function findPassageLinks(text: string, passageNames?: ReadonlySet<string>): PassageLink[] {
  return markupPassageLinks(text, readContext(text, passageNames));
}

/**
 * A part of passage markup that `walkPassageMarkup` reads apart from text. The text between parts is what the
 * wikifier prints, apart from markup this module doesn't tell apart (see `findPassageLinks`).
 */
export type MarkupRegion =
  /** A macro tag, and where a `<<link`, `<<button` or `<<goto` first appears unquoted in its arguments. */
  | { readonly kind: 'macro'; readonly start: number; readonly end: number; readonly scanned: ScannedTag }
  /** The body of a `<<script>>` tag, JavaScript up to `codeEnd`, and its closing tag up to `end`. */
  | { readonly kind: 'script-body'; readonly start: number; readonly codeEnd: number; readonly end: number }
  /** Link or image markup, the passage it names, if known, and the text a link shows. */
  | {
      readonly kind: 'link';
      readonly start: number;
      readonly end: number;
      readonly link: PassageLink | undefined;
      readonly label: string | undefined;
    }
  /**
   * A comment, or the opener of one that isn't closed, which SugarCube drops; or italics markup (`//`), which shows
   * no text of its own.
   */
  | { readonly kind: 'comment'; readonly start: number; readonly end: number }
  /**
   * A `<script>` element up to its `</script>`, whose content starts at `contentStart`; or, when it isn't closed
   * (`complete` false), only its opener, after which the content is read as markup.
   */
  | {
      readonly kind: 'script-element';
      readonly start: number;
      readonly contentStart: number;
      readonly end: number;
      readonly complete: boolean;
    }
  /** An HTML start tag that SugarCube's `htmlTag` parser matches, and the passage its `data-passage` names. */
  | {
      readonly kind: 'html-tag';
      readonly start: number;
      readonly end: number;
      readonly link: PassageLink | undefined;
      readonly tag: HtmlStartTagRead;
    }
  /**
   * An element SugarCube reads with a parser of its own (`<style>`, `<svg>`, `<html>`, `<nowiki>`), up to its end, or
   * only its opener when the parser finds no end; told apart only when the walk is asked to (see `walkPassageMarkup`).
   */
  | { readonly kind: 'own-element'; readonly start: number; readonly end: number; readonly element: OwnElement };

/**
 * Walks passage markup in order, as SugarCube's wikifier walks it (see `findPassageLinks`), telling `visit` about
 * each part it reads apart from text, in order and without overlaps. With `ownElements`, the elements SugarCube reads
 * with parsers of their own are read as those parsers read them (see `ownElementReader`), and the walk goes on after
 * them; without, as the link check reads them, their tags are markup and what they hold is walked.
 */
export function walkPassageMarkup(
  text: string,
  visit: (region: MarkupRegion) => void,
  options: { readonly ownElements?: boolean } = {},
): void {
  walkMarkup(text, readContext(text), visit, options.ownElements ?? false);
}

function walkMarkup(
  text: string,
  context: ReadContext,
  visit: (region: MarkupRegion) => void,
  ownElements = false,
): void {
  const readOwnElement = ownElements ? ownElementReader(text) : undefined;
  const matchTagAt = tagMatcher(text);
  const readComment = commentReader(text);
  const readScriptElement = scriptElementReader(text);
  const readHtmlTag = htmlTagReader(text, context.passageNames, context.tagBudget);
  let findScriptCloser: ((opener: MacroTag) => MacroTag | undefined) | undefined;

  /** Reads the region `opener` opens, telling `visit` about it; returns where the walk goes on. */
  const regionEnd = (opener: RegExpExecArray): number => {
    const start = opener.index;
    const kind = regionKind(opener[0]);
    switch (kind) {
      case 'markup': {
        const markup = linkMarkupAt(text, start, context.passageNames, context.markupBudget);
        if (markup === undefined) {
          // SugarCube prints the opener it matched and reads on after it.
          return start + opener[0].length;
        }
        visit({ kind: 'link', start, end: markup.end, link: markup.link, label: markup.label });
        return markup.end;
      }
      case '//':
        // Italics, whose text is read on; `//*` is not a comment.
        visit({ kind: 'comment', start, end: start + 2 });
        return start + 2;
      case '/*':
      case '/%':
      case '<!--': {
        // A comment that isn't closed: SugarCube drops its opener and reads on.
        const end = readComment(kind, start) ?? start + kind.length;
        visit({ kind: 'comment', start, end });
        return end;
      }
      case 'script': {
        const element = readScriptElement(start);
        if (element.openerEnd === undefined) {
          // Not an opener SugarCube reads.
          return start + 1;
        }
        const complete = element.close !== undefined;
        // Unclosed, SugarCube reads the opener and nothing more; the content is markup.
        const end = element.close === undefined ? element.openerEnd : element.close + 9;
        visit({ kind: 'script-element', start, contentStart: element.openerEnd, end, complete });
        return end;
      }
      case 'tag': {
        const own = readOwnElement !== undefined && startsOwnElement(text, start) ? readOwnElement(start) : undefined;
        if (own !== undefined) {
          const end = own.closed?.end ?? own.openerEnd;
          visit({ kind: 'own-element', start, end, element: own });
          return end;
        }
        const read = readHtmlTag(start);
        if (read.tag !== undefined) {
          visit({ kind: 'html-tag', start, end: read.end, link: read.link, tag: read.tag });
        }
        return read.end;
      }
      default: {
        const _exhaustive: never = kind;
        throw new Error(`unhandled region: ${String(_exhaustive)}`);
      }
    }
  };

  // The next `<<` and region opener at or after `pos`, searched again only once `pos` passes them.
  let macro = -2;
  let region: RegExpExecArray | null | undefined;
  let pos = 0;
  for (;;) {
    if (macro !== -1 && macro < pos) {
      macro = text.indexOf('<<', pos);
    }
    if (region !== null && (region === undefined || region.index < pos)) {
      REGION_OPEN_RE.lastIndex = pos;
      region = REGION_OPEN_RE.exec(text);
    }
    if (region !== null && (macro === -1 || region.index < macro)) {
      pos = regionEnd(region);
      continue;
    }
    if (macro === -1) {
      return;
    }
    const scanned = matchTagAt(macro);
    if (scanned === undefined) {
      pos = macro + 2;
      continue;
    }
    const { tag } = scanned;
    visit({ kind: 'macro', start: tag.start, end: tag.end, scanned });
    pos = tag.end;
    if (tag.name === 'script') {
      findScriptCloser ??= scriptBodyCloser(text, context.budget);
      const closer = findScriptCloser(tag);
      if (closer !== undefined) {
        visit({ kind: 'script-body', start: tag.end, codeEnd: closer.start, end: closer.end });
        pos = closer.end;
      }
    }
  }
}

function markupPassageLinks(text: string, context: ReadContext): PassageLink[] {
  if (
    context.depth > MAX_STRING_DEPTH ||
    (!text.includes('<<') && !text.includes('[[') && !HAS_TAG_OPEN_RE.test(text) && !HAS_IMAGE_OPEN_RE.test(text))
  ) {
    return [];
  }
  // For the calls inside tags' arguments, which also come in increasing order.
  const matchInnerTagAt = tagMatcher(text);
  const links: PassageLink[] = [];
  walkMarkup(text, context, (region) => {
    switch (region.kind) {
      case 'link':
      case 'html-tag':
        if (region.link !== undefined) {
          links.push(region.link);
        }
        return;
      case 'macro': {
        const { tag, innerCall } = region.scanned;
        append(links, tagPassageLinks(tag, context));
        const inner = innerCall === undefined ? undefined : innerPassageLink(matchInnerTagAt, innerCall);
        if (inner !== undefined) {
          links.push(inner);
        }
        return;
      }
      case 'script-body':
        append(links, javaScriptPassageLinks(text.slice(region.start, region.codeEnd), context, 'strict'));
        return;
      case 'script-element':
        if (region.complete) {
          append(
            links,
            scriptElementPassageLinks(
              text.slice(region.start, region.end),
              region.contentStart - region.start,
              context,
            ),
          );
        }
        return;
      case 'comment':
      case 'own-element':
        return;
      default: {
        const _exhaustive: never = region;
        throw new Error(`unhandled region: ${JSON.stringify(_exhaustive)}`);
      }
    }
  });
  return links;
}

/**
 * The passages that link markup and `<<link>>` and `<<goto>>` calls in the strings of JavaScript
 * source name, such as a script passage or a `<<script>>` body: `$.wiki('<<goto "Room">>')`.
 * Code outside the strings isn't markup, so a call put together while the story plays, such as
 * `'<<goto "' + target + '">>'`, names no passage here, nor does an array of arrays (`[[0, 1]]`).
 */
export function findJavaScriptPassageLinks(source: string, passageNames?: ReadonlySet<string>): PassageLink[] {
  return javaScriptPassageLinks(source, readContext(source, passageNames), 'strict');
}

/**
 * What JavaScript source must contain for one of its string or template literals to hold a call
 * or link markup that is read. A value holding `<<`: each `<` in it is written as `<`, `\<`,
 * `\x3c`, `\u003c`, `\u{…}` or, in sloppy mode, the octal `\74` or `\074`; two can be next to
 * each other with only line continuations between, and the first is `<` or `\<` (then the source
 * holds `<<` or `<\`) or one of the others. A value holding `[[`, likewise: the source holds `[[`,
 * a `[` before `\[` or a line continuation, `\x5b`, `\u005b`, `\u{` or the octal `\133`. A value
 * holding image markup (`[img[`, `[<img[`, `[>img[`): the source holds a `[` (or one of its
 * escapes, above) followed by an `i`, by `<` or `>` and an `i`, or by an escape. Or a value
 * holding an HTML start tag, such as an element with a `data-passage` attribute or a `<script>`
 * element, whose own strings can make `<<` or `[[` from escapes the outer string encodes: the `<`
 * is written as above, and the source holds `<` followed by a letter or a `\`, or one of its escapes.
 */
const MAY_HOLD_LINK_RE = new RegExp(
  String.raw`<<|<\\|\\x3c|\\u003c|\\u\{|\\0?74|<[a-z]|\[\[|\[\\[[${LINE_TERMINATORS}]|\\x5b|\\u005b|\\133|\[[<>]?[i\\]`,
  'i',
);

/**
 * The passages named in the strings of the scripts that run when SugarCube inserts `markup`, the
 * `<script>` markup its `verbatimScriptTag` parser matched, whose opener ends at `contentStart`
 * (see `scriptsJQueryRuns`): a classic
 * script is sloppy-mode code, a module script module code. A script that does not run, such as a
 * template (`type="text/template"`), JSON or one with a `src`, names no passage.
 */
function scriptElementPassageLinks(markup: string, contentStart: number, context: ReadContext): PassageLink[] {
  // The code of every script in it lies after the opener.
  if (context.depth >= MAX_STRING_DEPTH || !MAY_HOLD_LINK_RE.test(markup.slice(contentStart))) return [];
  return scriptsJQueryRuns(markup).flatMap((script) =>
    javaScriptPassageLinks(script.code, context, script.kind === 'module' ? 'module' : 'sloppy'),
  );
}

/** The passages named in the strings of JavaScript `source`, evaluated in the given mode. */
function javaScriptPassageLinks(source: string, context: ReadContext, mode: ScriptMode): PassageLink[] {
  if (context.depth >= MAX_STRING_DEPTH || !MAY_HOLD_LINK_RE.test(source)) {
    // No string in it can hold a link or a macro call.
    return [];
  }
  const inner = deeper(context);
  const links: PassageLink[] = [];
  for (const value of javaScriptStrings(source, mode)) {
    append(links, markupPassageLinks(value, inner));
  }
  return links;
}
