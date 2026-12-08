/**
 * Where things are in an HTML document, as a browser's HTML parser sees them.
 *
 * Every structural location twee-ts needs in HTML is read here from a parse by parse5 (bundled), through its public
 * API with source locations, and never by matching markup text: the end and start of the head (for modules, the head
 * file and the Vite client), the Twine 1 store area (for the IFID comment), the context of each placeholder in a
 * story format template (for escaping), and the story data of compiled HTML (for the decompiler).
 *
 * Supported subset: any input, read as the WHATWG HTML parser reads it with scripting enabled (as story formats run),
 * which is how parse5 reads it. Content inserted into the head becomes HTML-namespace children of the head element
 * (never text, a comment, an attribute value, template content or CDATA); where no such point exists, nothing is
 * inserted and the caller reports it.
 */
import { defaultTreeAdapter, parseFragment, Parser, Tokenizer, TokenizerMode, html as htmlSpec } from 'parse5';
import type { DefaultTreeAdapterMap, DefaultTreeAdapterTypes, ParserOptions } from 'parse5';
import { cssContexts, javaScriptContexts, jsonContexts } from './code-context.js';
import type { InContext, SourceRange } from './code-context.js';
import { attrEscape } from './escape.js';
import type { InsertionContext } from './escape.js';
import { TweeTsError } from './errors.js';
import { pushAll } from './util.js';

type HtmlDocument = DefaultTreeAdapterTypes.Document;
/** An element of a parsed document. */
export type HtmlElement = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type HtmlNode = DefaultTreeAdapterTypes.Node;

const HTML_NS = htmlSpec.NS.HTML;

/** The source range `[start, end)` of the content of a CDATA section the tokenizer read. */
interface CdataSection {
  readonly start: number;
  readonly end: number;
}

/**
 * Reserve decoded private-use characters before the tree drops duplicate attributes or ignored elements (#581).
 * parse5 8.1.1 appends decoded references through its pending-run hook, including values in discarded attributes.
 * Its own attribute-name index now provides the bounded duplicate checks needed for #493.
 *
 * It also records the CDATA sections it reads. Whether `<![CDATA[` opens one depends on the tree builder's adjusted
 * current node when the tokenizer reaches it (foreign content, not an HTML element), which the source text and the
 * finished tree cannot tell: parse5 merges text read before and after it into one node, and foster parenting or an
 * integration point can put text read in HTML content into a foreign element (#622).
 */
class TemplateTokenizer extends Tokenizer {
  /** Decoded private-use characters, including values of duplicate attributes the tree discards. */
  readonly referencedPrivateUse = new Set<number>();
  /** Where the content of each CDATA section read starts, in source order. */
  private readonly cdataStarts: number[] = [];
  /** Where the content of each CDATA section read ends; a section still open at the end of the input has none. */
  private readonly cdataEnds: number[] = [];

  /** The CDATA sections read, in source order; one still open at the end of the input ends there. */
  get cdataSections(): readonly CdataSection[] {
    return this.cdataStarts.map((start, i) => ({ start, end: this.cdataEnds[i] ?? Number.POSITIVE_INFINITY }));
  }

  protected override _stateMarkupDeclarationOpen(cp: number): void {
    super._stateMarkupDeclarationOpen(cp);
    // The current code point is the last of `<![CDATA[`.
    if (this.state === TokenizerMode.CDATA_SECTION) this.cdataStarts.push(this.preprocessor.offset + 1);
  }

  protected override _stateCdataSectionEnd(cp: number): void {
    super._stateCdataSectionEnd(cp);
    // The current code point is the `>` of `]]>`.
    if (this.state === TokenizerMode.DATA) this.cdataEnds.push(this.preprocessor.offset - 2);
  }

  protected override _extendRunWith(text: string, cpOffset: number): void {
    for (const character of text) {
      const cp = character.charCodeAt(0);
      if (cp >= 0xe000 && cp <= 0xf8ff) this.referencedPrivateUse.add(cp);
    }
    super._extendRunWith(text, cpOffset);
  }
}

/** Install the template tokenizer before either document input or fragment-context initialization is read. */
class HtmlParser extends Parser<DefaultTreeAdapterMap> {
  declare tokenizer: TemplateTokenizer;

  constructor(
    options?: ParserOptions<DefaultTreeAdapterMap>,
    document?: HtmlDocument,
    fragmentContext?: HtmlElement | null,
    scriptHandler?: null | ((pendingScript: HtmlElement) => void),
  ) {
    super(options, document, fragmentContext, scriptHandler);
    const { inForeignNode } = this.tokenizer;
    this.tokenizer = new TemplateTokenizer(this.options, this);
    this.tokenizer.inForeignNode = inForeignNode;
  }

  /** Transfer all siblings once, for both adoption-agency recovery and finished fragment extraction (#381). */
  override _adoptNodes(donor: ParentNode, recipient: ParentNode): void {
    const children = donor.childNodes;
    donor.childNodes = [];
    for (const child of children) {
      child.parentNode = null;
      // Keep the adapter's depth checks and subtree-depth invalidation on every placement.
      this.treeAdapter.appendChild(recipient, child);
    }
  }
}

/**
 * The deepest nesting of elements read from HTML, as Chromium's parser limits it (512). An HTML parser looks through
 * the open elements at many tags, so reading costs the size of the document times its depth; deeper documents are
 * rejected rather than read for minutes (#381). Twine's own HTML and story format templates nest a few dozen deep.
 */
export const MAX_HTML_DEPTH = 512;

/** HTML nested more than `MAX_HTML_DEPTH` elements deep. */
export class HtmlNestingError extends TweeTsError {
  constructor() {
    super(`HTML nests more than ${String(MAX_HTML_DEPTH)} elements deep.`, [], { code: 'BUILD_FAILED' });
  }
}

/**
 * parse5's tree adapter, rejecting an element that would lie more than `MAX_HTML_DEPTH` elements deep (template
 * contents count as children of their template). The depth of each parent is remembered, so a check costs a lookup;
 * when the parser moves a node (the adoption agency algorithm), what was remembered is dropped and worked out again,
 * by walking up at most `MAX_HTML_DEPTH` or so parents. Either way the checks add work in proportion to the size of
 * the document.
 */
function depthLimitedTreeAdapter(): typeof defaultTreeAdapter {
  const templateOfContent = new WeakMap<ParentNode, ParentNode>();
  // Repeated html/body tags merge into the same element. Index its existing names once, rather than
  // rebuilding parse5's Set from the growing attribute array for every start tag (#495).
  const adoptedNames = new WeakMap<HtmlElement, Set<string>>();
  const parentOf = (node: ParentNode): ParentNode | null | undefined =>
    'parentNode' in node ? node.parentNode : templateOfContent.get(node);
  // The number of elements from a node up to the root, itself included, for the current `moves`.
  const known = new WeakMap<ParentNode, { readonly depth: number; readonly moves: number }>();
  let moves = 0;
  const depthOf = (start: ParentNode): number => {
    const unknown: ParentNode[] = [];
    let depth = 0;
    for (let node: ParentNode | null | undefined = start; node !== null && node !== undefined; node = parentOf(node)) {
      const remembered = known.get(node);
      if (remembered?.moves === moves) {
        depth = remembered.depth;
        break;
      }
      unknown.push(node);
    }
    for (const node of unknown.reverse()) {
      if (isElement(node)) depth += 1;
      known.set(node, { depth, moves });
    }
    return depth;
  };
  const checkDepth = (parent: ParentNode, child: ChildNode): void => {
    if (!isElement(child)) return;
    // An element that already has children is a subtree moving in: depths remembered inside it are stale.
    if (child.childNodes.length > 0 || (templateContent(child)?.childNodes.length ?? 0) > 0) moves += 1;
    const depth = depthOf(parent) + 1;
    if (depth > MAX_HTML_DEPTH) {
      throw new HtmlNestingError();
    }
    known.set(child, { depth, moves });
  };
  const placed = checkDepth;
  return {
    ...defaultTreeAdapter,
    adoptAttributes(recipient, attrs) {
      let names = adoptedNames.get(recipient);
      if (names === undefined) {
        names = new Set(recipient.attrs.map((attr) => attr.name));
        adoptedNames.set(recipient, names);
      }
      for (const attr of attrs) {
        if (names.has(attr.name)) continue;
        names.add(attr.name);
        recipient.attrs.push(attr);
      }
    },
    appendChild(parent, child) {
      placed(parent, child);
      defaultTreeAdapter.appendChild(parent, child);
    },
    insertBefore(parent, child, reference) {
      placed(parent, child);
      // Foster parenting normally inserts just before the last child (the open table). Searching from the end
      // avoids scanning all preceding sibling tables for every insertion.
      parent.childNodes.splice(parent.childNodes.lastIndexOf(reference), 0, child);
      child.parentNode = parent;
    },
    insertTextBefore(parent, text, reference) {
      const index = parent.childNodes.lastIndexOf(reference);
      const previous = parent.childNodes[index - 1];
      if (previous !== undefined && defaultTreeAdapter.isTextNode(previous)) {
        previous.value += text;
      } else {
        const child = defaultTreeAdapter.createTextNode(text);
        parent.childNodes.splice(index, 0, child);
        child.parentNode = parent;
      }
    },
    detachNode(node) {
      // A node moves: the depths below it change.
      moves += 1;
      defaultTreeAdapter.detachNode(node);
    },
    setTemplateContent(template, content) {
      templateOfContent.set(content, template);
      defaultTreeAdapter.setTemplateContent(template, content);
    },
  };
}

/**
 * Parse a whole document as a browser does with scripting enabled, with the source location of every node unless
 * `locations` is false. parse5 preprocesses the input stream as the HTML standard does (CRLF and CR become LF; NUL
 * is dropped from text and becomes U+FFFD elsewhere); source locations are offsets into `html` as given. Throws a
 * `TweeTsError` when elements nest more than `MAX_HTML_DEPTH` deep (an `HtmlNestingError`).
 */
export function parseHtml(html: string, locations = true): HtmlDocument {
  return readHtml(html, locations).document;
}

/** Retain tokenizer evidence as well as the document tree. */
function readHtml(html: string, locations: boolean): HtmlParser {
  const parser = new HtmlParser({
    sourceCodeLocationInfo: locations,
    scriptingEnabled: true,
    treeAdapter: depthLimitedTreeAdapter(),
  });
  parser.tokenizer.write(html, true);
  return parser;
}

/** Parse `html` as the content of a `div` element, as `parseHtml()` reads a document. */
function parseHtmlFragment(html: string): DefaultTreeAdapterTypes.DocumentFragment {
  const parser = HtmlParser.getFragmentParser(FRAGMENT_CONTEXT, {
    scriptingEnabled: true,
    treeAdapter: depthLimitedTreeAdapter(),
  });
  parser.tokenizer.write(html, true);
  return parser.getFragment();
}

function isElement(node: HtmlNode): node is HtmlElement {
  return 'tagName' in node;
}

function isHtmlElement(node: HtmlNode, tagName: string): node is HtmlElement {
  return isElement(node) && node.tagName === tagName && node.namespaceURI === HTML_NS;
}

function childrenOf(node: HtmlNode): readonly ChildNode[] {
  return 'childNodes' in node ? node.childNodes : [];
}

/** The content of a `template` element (in any namespace parse5 gives one), or `undefined`. */
function templateContent(node: HtmlNode): ParentNode | undefined {
  return 'content' in node ? node.content : undefined;
}

/** A node of a tree walk, and whether it lies inside the content of a template element. */
interface Visit {
  readonly node: ChildNode;
  readonly inTemplate: boolean;
}

/**
 * The nodes under `root` in tree order (an iterative walk, so deep documents don't overflow the stack). Template
 * contents are walked too when `intoTemplates`, after the template's children; a browser's `textContent`,
 * `getElementById` and `querySelector` don't look into them.
 */
function* descendants(root: HtmlNode, intoTemplates: boolean): Generator<Visit> {
  const stack: Visit[] = [...childrenOf(root)].reverse().map((node) => ({ node, inTemplate: false }));
  for (let visit = stack.pop(); visit !== undefined; visit = stack.pop()) {
    yield visit;
    const { node, inTemplate } = visit;
    const content = intoTemplates ? templateContent(node) : undefined;
    if (content !== undefined) {
      for (const child of [...content.childNodes].reverse()) stack.push({ node: child, inTemplate: true });
    }
    for (const child of [...childrenOf(node)].reverse()) stack.push({ node: child, inTemplate });
  }
}

/** The elements in tree order, outside template contents, that `matches`; as `querySelectorAll()` finds them. */
function* findElements(doc: HtmlDocument, matches: (element: HtmlElement) => boolean): Generator<HtmlElement> {
  for (const { node } of descendants(doc, false)) {
    if (isElement(node) && matches(node)) yield node;
  }
}

/** The first element in tree order, outside template contents, that `matches`; as `querySelector()` finds it. */
function findElement(doc: HtmlDocument, matches: (element: HtmlElement) => boolean): HtmlElement | undefined {
  for (const element of findElements(doc, matches)) return element;
  return undefined;
}

/** The value of an element's attribute (in no namespace), or `undefined`. */
export function attributeOf(element: HtmlElement, name: string): string | undefined {
  return element.attrs.find((attr) => attr.name === name && attr.namespace === undefined)?.value;
}

/** The first live HTML base URL (template contents do not affect the document). */
export function documentBaseHref(html: string): string | undefined {
  const element = findElement(
    parseHtml(html),
    (element) => isHtmlElement(element, 'base') && attributeOf(element, 'href') !== undefined,
  );
  return element === undefined ? undefined : attributeOf(element, 'href');
}

/** The text of an element as the DOM's `textContent` gives it: all its descendant text, outside template contents. */
export function textContent(element: HtmlElement): string {
  let text = '';
  for (const { node } of descendants(element, false)) {
    if (node.nodeName === '#text' && 'value' in node) text += node.value;
  }
  return text;
}

/** The children of an element that are elements, outside template contents. */
export function childElements(element: HtmlElement): readonly HtmlElement[] {
  return element.childNodes.filter(isElement);
}

/** The Twine 2 story data: the first `tw-storydata` element, in any namespace, as `querySelector()` finds it. */
export function findStoryData(doc: HtmlDocument): HtmlElement | undefined {
  return findElement(doc, (element) => element.tagName === 'tw-storydata');
}

/**
 * Whether any text of the document, script and style text included, or any comment, contains `needle`. Markup
 * that only holds the text in an attribute value does not count.
 */
export function documentTextContains(doc: HtmlDocument, needle: string): boolean {
  for (const { node } of descendants(doc, false)) {
    if (node.nodeName === '#text' && 'value' in node && node.value.includes(needle)) return true;
    if (node.nodeName === '#comment' && 'data' in node && node.data.includes(needle)) return true;
  }
  return false;
}

/** What names the Twine 1 store area in diagnostics. */
export const STORE_AREA_DESCRIPTION = 'element with the id "store-area" or "storeArea"';

/** The ids of the Twine 1 store area: SugarCube's, then that of the Twine 1.4 story formats. */
const STORE_AREA_IDS: readonly [string, string] = ['store-area', 'storeArea'];

/**
 * The Twine 1 store area, as a story format's `getElementById()` finds it: the first element with the id
 * `store-area` or `storeArea`, or with `prefer`, the first `store-area` element if there is one (as Tweego picks the
 * one for the IFID comment).
 */
export function findStoreArea(doc: HtmlDocument, prefer = false): HtmlElement | undefined {
  const isStoreArea = (id: string | undefined): boolean => STORE_AREA_IDS.some((storeId) => storeId === id);
  if (prefer) {
    const first = findElement(doc, (element) => attributeOf(element, 'id') === STORE_AREA_IDS[0]);
    if (first !== undefined) return first;
  }
  return findElement(doc, (element) => isStoreArea(attributeOf(element, 'id')));
}

/**
 * Every story the document holds, in tree order, of which a story format reads only one: each `tw-storydata`
 * element, and each Twine 1 store area that holds a tiddler (so that an empty store area a Twine 2 format's template
 * has is not counted).
 */
export function findStories(doc: HtmlDocument): HtmlElement[] {
  return [
    ...findElements(
      doc,
      (element) =>
        element.tagName === 'tw-storydata' ||
        (STORE_AREA_IDS.some((id) => id === attributeOf(element, 'id')) && childElements(element).some(isTiddler)),
    ),
  ];
}

/** Whether `element` is a Twine 1 tiddler: a `div` with a `tiddler` attribute, which holds a passage. */
export function isTiddler(element: HtmlElement): boolean {
  return element.tagName === 'div' && attributeOf(element, 'tiddler') !== undefined;
}

/** The Twine 1 archive: the store area holding `count` tiddlers, `data`. */
export function twine1ArchiveStoreArea(count: number, data: string): string {
  return `<div id="${STORE_AREA_IDS[1]}" data-size="${count}">${data}</div>\n`;
}

/**
 * An element the HTML parser reads as it reads story data: a `tw-storydata` element (Twine 2) or a tiddler `div`
 * (Twine 1), holding text when `hasText` says the story data holds passage text that is not whitespace (text in the
 * body keeps a later `frameset` start tag from replacing the body, as such passage text does).
 */
export function storyDataProbe(format: 'twine2' | 'twine1', hasText: boolean): string {
  const text = hasText ? 'x' : '';
  return format === 'twine2' ? `<tw-storydata hidden>${text}</tw-storydata>` : `<div tiddler="">${text}</div>`;
}

/** What follows the story data of a pre-1.4 Twine 1 format that has no footer file (as Tweego writes it). */
export const DEFAULT_TWINE1_FOOTER = '</div>\n</body>\n</html>\n';

/** The head element of a document: the `head` child of the root `html` element. */
function documentHead(doc: HtmlDocument): HtmlElement | undefined {
  const root = doc.childNodes.find((node) => isHtmlElement(node, 'html'));
  return root === undefined ? undefined : root.childNodes.find((node) => isHtmlElement(node, 'head'));
}

/**
 * A canonical serialization of the document tree, with the nodes that start in `[from, to)` left out: elements with
 * their namespace and attributes, text, comments, the doctype, template contents, and the document mode. Two
 * documents with the same key build the same DOM, so inserting `[from, to)` changed nothing else when the key of the
 * document with it equals the key of the document without it.
 */
function structureKey(
  doc: HtmlDocument,
  from = 0,
  to = 0,
  editText: (text: string) => string = (text) => text,
): string {
  const parts: string[] = [doc.mode];
  // Adjacent text nodes on either side of an insertion merge or split; their text is what counts.
  let text: string | undefined;
  const flushText = (): void => {
    if (text !== undefined && text !== '') parts.push(`#text${JSON.stringify(text)}`);
    text = undefined;
  };
  const inserted = (node: ChildNode): boolean => {
    const start = node.sourceCodeLocation?.startOffset;
    return start !== undefined && start >= from && start < to;
  };
  // An explicit stack, so that the depth of the document does not decide the depth of the call stack. A task is a
  // node to write or a step to run after the nodes before it (the closing of an element, a template's content).
  type Task = ChildNode | (() => void);
  const stack: Task[] = [...doc.childNodes].reverse();
  const visit = (child: ChildNode): void => {
    if (inserted(child)) return;
    if ('value' in child) {
      text = (text ?? '') + editText(child.value);
      return;
    }
    flushText();
    if (isElement(child)) {
      const attrs = child.attrs.map((attr) => ({ ...attr, value: editText(attr.value) }));
      parts.push(`<${child.namespaceURI} ${child.tagName}${JSON.stringify(attrs)}>`);
      const content = templateContent(child);
      const steps: Task[] = [...child.childNodes];
      if (content !== undefined) {
        // One push per node: spreading a list into the call would pass an argument for each child of a wide template.
        steps.push(() => parts.push('<#content>'));
        for (const node of content.childNodes) steps.push(node);
        steps.push(() => {
          flushText();
          parts.push('</#content>');
        });
      }
      steps.push(() => {
        flushText();
        parts.push('</>');
      });
      for (const step of steps.reverse()) stack.push(step);
    } else if ('data' in child) {
      parts.push(`#comment${JSON.stringify(editText(child.data))}`);
    } else {
      parts.push(`#doctype${JSON.stringify([child.name, child.publicId, child.systemId])}`);
    }
  };
  for (let task = stack.pop(); task !== undefined; task = stack.pop()) {
    if (typeof task === 'function') task();
    else visit(task);
  }
  flushText();
  return parts.join('\n');
}

/**
 * Whether replacing `[start, end)` of `html` (parsed as `doc`) with the element `probe` makes the probe an element of
 * the live document (in the HTML namespace, outside template contents) and changes nothing else: so that markup like
 * the probe written there becomes elements of the page. `[start, end)` lies in text.
 */
export function replacementIsLiveElement(
  html: string,
  doc: HtmlDocument,
  start: number,
  end: number,
  probe: string,
): boolean {
  const { before, after } = replaced(html, doc, start, end, probe);
  const found = [...descendants(after, true)].find(({ node }) => node.sourceCodeLocation?.startOffset === start);
  const live = found !== undefined && !found.inTemplate && isElement(found.node) && found.node.namespaceURI === HTML_NS;
  return live && structureKey(after, start, start + probe.length) === before;
}

/**
 * Whether removing `[start, end)` of `html` (parsed as `doc`) changes nothing but that text: the template text on
 * either side may join into a sequence the tokenizer reads (`<!` and `--` making `<!--`), which matters only where it
 * changes the document. `[start, end)` lies in text, a comment or an attribute value.
 */
export function removalKeepsStructure(html: string, doc: HtmlDocument, start: number, end: number): boolean {
  const { before, after } = replaced(html, doc, start, end, '');
  return structureKey(after) === before;
}

/** The structure key of `doc` without the text `[start, end)` of `html`, and the parse of `html` with `text` there. */
function replaced(
  html: string,
  doc: HtmlDocument,
  start: number,
  end: number,
  text: string,
): { readonly before: string; readonly after: HtmlDocument } {
  const removed = html.slice(start, end);
  return {
    before: structureKey(doc, 0, 0, (value) => value.replace(removed, '')),
    after: parseHtml(html.slice(0, start) + text + html.slice(end)),
  };
}

/** Insert `text` into `html` at `offset`. */
function insertAt(html: string, offset: number, text: string): string {
  return html.slice(0, offset) + text + html.slice(offset);
}

/**
 * Whether inserting `text` at `offset` in `html` (parsed as `doc`, with structure key `key`) adds nodes to the
 * document's head only: every node parsed from `text` is in the head, and everything else builds as before.
 */
function insertsIntoHead(html: string, key: string, offset: number, text: string): boolean {
  const after = parseHtml(insertAt(html, offset, text));
  const end = offset + text.length;
  if (structureKey(after, offset, end) !== key) return false;
  const head = documentHead(after);
  const isInserted = (start: number | undefined): boolean => start !== undefined && start >= offset && start < end;
  const inserted = [...descendants(after, true)].filter(({ node }) => isInserted(node.sourceCodeLocation?.startOffset));
  // Something must be there: the parser drops content that a frameset replaces, for one.
  return (
    inserted.length > 0 &&
    inserted.every(({ node }) => {
      const parent = node.parentNode;
      return parent === head || isInserted(parent?.sourceCodeLocation?.startOffset);
    })
  );
}

/** A probe element, inserted to check that a place puts elements into the head. */
const PROBE = '<script></script>';

/** Where content goes into a document's head, and how that place was found. */
export interface HeadPlacement {
  readonly offset: number;
  /**
   * `end-tag`: before the closing head tag that ends the head. `implicit-end`: where the head ends without one (at
   * the tag or text that implies the end, or at the end of the document). `start-tag`: after the head start tag.
   * `implied-start`: where the parser creates the head with no head start tag.
   */
  readonly how: 'end-tag' | 'implicit-end' | 'start-tag' | 'implied-start';
}

/** Offsets, in order of preference, where an insertion may put elements at the end of the head. */
function headEndCandidates(doc: HtmlDocument, head: HtmlElement): number[] {
  const candidates: number[] = [];
  const location = head.sourceCodeLocation;
  if (location !== undefined && location !== null) candidates.push(location.endOffset);
  const lastChildEnd = head.childNodes.reduce<number | undefined>(
    (end, child) => child.sourceCodeLocation?.endOffset ?? end,
    undefined,
  );
  if (lastChildEnd !== undefined) candidates.push(lastChildEnd);
  pushAll(candidates, headStartCandidates(doc));
  return candidates;
}

/** Offsets, in order of preference, where an insertion may put elements at the start of an implied head. */
function headStartCandidates(doc: HtmlDocument): number[] {
  const candidates: number[] = [];
  const root = doc.childNodes.find((node) => isHtmlElement(node, 'html'));
  const rootStart = root?.sourceCodeLocation?.startTag?.endOffset;
  if (rootStart !== undefined) candidates.push(rootStart);
  const doctypeEnd = doc.childNodes.find((node) => node.nodeName === '#documentType')?.sourceCodeLocation?.endOffset;
  if (doctypeEnd !== undefined) candidates.push(doctypeEnd);
  // Before the first node that the document element holds, after any leading doctype and comments.
  if (root !== undefined) {
    for (const { node } of descendants(root, false)) {
      const start = node.sourceCodeLocation?.startOffset;
      if (start !== undefined) {
        candidates.push(start);
        break;
      }
    }
  }
  candidates.push(0);
  return [...new Set(candidates)];
}

/**
 * Where content goes to come last in the head of `html`: before the closing head tag that ends the head (as Tweego
 * places it, when an element put there lands in the head); without one, where the head ends implicitly; with no head start tag either, where the parser creates
 * the head. Each place is checked by parsing the document with a probe element there. `undefined` when
 * no place puts elements into the head.
 */
export function locateHeadEnd(html: string, doc: HtmlDocument = parseHtml(html)): HeadPlacement | undefined {
  const head = documentHead(doc);
  if (head === undefined) return undefined;
  const endTag = head.sourceCodeLocation?.endTag;
  const key = structureKey(doc);
  // A closing head tag the parser ignores (inside an open template element, say) is still recorded as the head's
  // end tag, so it counts only where an element put there really lands in the head.
  if (endTag !== undefined && insertsIntoHead(html, key, endTag.startOffset, PROBE)) {
    return { offset: endTag.startOffset, how: 'end-tag' };
  }
  const how = head.sourceCodeLocation ? 'implicit-end' : 'implied-start';
  const offset = headEndCandidates(doc, head).find((candidate) => insertsIntoHead(html, key, candidate, PROBE));
  return offset === undefined ? undefined : { offset, how };
}

/**
 * Where content goes to come first in the head of `html`: after the head start tag; without one, where the parser
 * creates the head (after the html start tag, after the doctype, or before the first node), checked by parsing the
 * document with `probe` there. `undefined` when no place puts elements into the head.
 *
 * A head start tag found in a parse of a prefix of the document is the one a parse of the whole document finds: the
 * parser reads left to right and never changes what it built for earlier tokens. So a long document whose head
 * starts early is parsed only up to there.
 */
export function locateHeadStart(html: string, probe: string = PROBE): HeadPlacement | undefined {
  const prefixLength = Math.min(html.length, HEAD_START_PREFIX);
  const startTag = documentHead(parseHtml(html.slice(0, prefixLength)))?.sourceCodeLocation?.startTag;
  if (startTag !== undefined) return { offset: startTag.endOffset, how: 'start-tag' };
  if (prefixLength === html.length) return locateImpliedHeadStart(html, parseHtml(html), probe);
  const doc = parseHtml(html);
  const fullStartTag = documentHead(doc)?.sourceCodeLocation?.startTag;
  if (fullStartTag !== undefined) return { offset: fullStartTag.endOffset, how: 'start-tag' };
  return locateImpliedHeadStart(html, doc, probe);
}

/** How much of a document `locateHeadStart()` parses first. */
const HEAD_START_PREFIX = 65536;

function locateImpliedHeadStart(html: string, doc: HtmlDocument, probe: string): HeadPlacement | undefined {
  const key = structureKey(doc);
  const offset = headStartCandidates(doc).find((candidate) => insertsIntoHead(html, key, candidate, probe));
  return offset === undefined ? undefined : { offset, how: 'implied-start' };
}

/**
 * Whether inserting `content` at `offset` in `html` keeps the rest of the document as it was and puts all of
 * `content` into the head. Content that is not (such as an unclosed comment or element, text, or body elements)
 * changes where the document's own nodes go.
 */
export function contentStaysInHead(html: string, doc: HtmlDocument, offset: number, content: string): boolean {
  return insertsIntoHead(html, structureKey(doc), offset, content);
}

/**
 * The start tag offset of the element that holds the text at `offset` (of the document `doc` was parsed from), when
 * that is an element of the template's own rather than `body`, such as the store area SugarCube 1 puts its story
 * data in. `undefined` in `body`, outside any element, or for an element with no start tag.
 */
export function locateTextContainer(doc: HtmlDocument, offset: number): number | undefined {
  for (const { node } of descendants(doc, false)) {
    const location = node.sourceCodeLocation;
    if (node.nodeName !== '#text' || location === undefined || location === null) continue;
    if (location.startOffset > offset || location.endOffset <= offset) continue;
    const parent = node.parentNode;
    if (parent === null || !isElement(parent)) return undefined;
    const isBody = parent.tagName === 'body' && parent.namespaceURI === HTML_NS;
    return isBody ? undefined : parent.sourceCodeLocation?.startTag?.startOffset;
  }
  return undefined;
}

/** The start tag offsets of the Twine 1 store area element, preferring `store-area` as Tweego does. */
export function locateStoreArea(doc: HtmlDocument): number | undefined {
  return findStoreArea(doc, true)?.sourceCodeLocation?.startTag?.startOffset;
}

/** The Vite client script element, for `src` (Vite's base followed by `@vite/client`). */
function viteClientTag(src: string): string {
  return `<script type="module" src="${attrEscape(src)}"></script>`;
}

/**
 * Add Vite's client script to `html` as the first element of its head (see `locateHeadStart()`). A document with no
 * place that leaves the rest of it as it was (one that is all an unclosed comment) still gets the client, after its
 * doctype (so it keeps its mode), where a comment that follows moves into the head.
 */
export function insertViteClient(html: string, src: string): string {
  const tag = viteClientTag(src);
  const placement = locateHeadStart(html, tag);
  const doctypeEnd = (): number | undefined =>
    parseHtml(html).childNodes.find((node) => node.nodeName === '#documentType')?.sourceCodeLocation?.endOffset;
  return insertAt(html, placement?.offset ?? doctypeEnd() ?? 0, tag);
}

/** The page the Vite dev server serves until the first compile succeeds, with Vite's client for `src`. */
export function viteWaitingPage(src: string): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    viteClientTag(src) +
    '<title>twee-ts</title></head><body><p>The story has not compiled yet.</p></body></html>'
  );
}

// --- Placeholder contexts ---

/** A placeholder in a template: the whole of it, and the part between its delimiters (`{{…}}` or `"…"`). */
export interface PlaceholderOccurrence {
  readonly start: number;
  readonly end: number;
  readonly innerStart: number;
  readonly innerEnd: number;
}

/** Where a placeholder sits, as parse5 reports it. */
export interface PlaceholderSite {
  readonly context: InsertionContext;
  /**
   * How the placeholder's delimiters are read: `inside` when they are part of the same text, comment or attribute
   * value as the name (`{{STORY_NAME}}` in a title); `attribute` when the placeholder is a whole quoted attribute
   * value (`data-size="STORY_SIZE"`); `string` when it is a whole JavaScript string literal (`"START_AT"`); `split`
   * when they are read apart from the name.
   */
  readonly delimiters: 'inside' | 'attribute' | 'string' | 'split';
}

/** The parse of a template with its placeholders, and the site of each placeholder. */
export interface TemplateAnalysis {
  /** The template with its placeholder names replaced by markers: what `doc` is the parse of, offset for offset. */
  readonly marked: string;
  readonly doc: HtmlDocument;
  readonly sites: readonly PlaceholderSite[];
}

/**
 * Parse `html` and find the site of each of `occurrences`.
 *
 * Each placeholder name is replaced, for the parse, by a marker of the same length made of private-use characters
 * that `html` doesn't contain, unique to the occurrence. A placeholder's characters (`{`, `}`, letters, `_`, and the
 * quotes kept as written) and the marker's take the same path through every tokenizer state (neither is an ASCII
 * letter after `<`, `</`, `&` or a tag name, nor whitespace, `>`, `=`, `/` or `-`), so the parse is that of the
 * template, with the same offsets; and where a marker ends up in the tree tells the placeholder's context.
 */
export function analyzeTemplate(html: string, occurrences: readonly PlaceholderOccurrence[]): TemplateAnalysis {
  const markers = makeMarkers(html, occurrences);
  const parts: string[] = [];
  let cursor = 0;
  for (const [i, occurrence] of occurrences.entries()) {
    parts.push(html.slice(cursor, occurrence.innerStart), markers[i] ?? '');
    cursor = occurrence.innerEnd;
  }
  parts.push(html.slice(cursor));
  const marked = parts.join('');
  const parser = readHtml(marked, true);
  const doc = parser.document;
  const found = findMarkers(doc, markers);
  const dropped: PlaceholderSite = { context: { kind: 'markup' }, delimiters: 'split' };
  const cdataBefore = inCdataSection(parser.tokenizer.cdataSections);
  const quotes = new WeakMap<HtmlElement, Map<string, '"' | "'" | ''>>();
  const quoteOf = (element: HtmlElement, name: string): '"' | "'" | '' => {
    const cached = contextCache(quotes, element);
    let quote = cached.get(name);
    if (quote === undefined) {
      quote = attributeQuote(html, element, name);
      cached.set(name, quote);
    }
    return quote;
  };
  const sites = occurrences.map((occurrence, i) => {
    const place = found.get(i);
    return place === undefined ? dropped : siteOf(html, place, occurrence, markers[i] ?? '', quoteOf, cdataBefore);
  });
  return { marked, doc, sites: resolveCodeContexts(html, occurrences, sites, found) };
}

/** Markers use a unique first character and filler absent from both literal and HTML-decoded content. */
function makeMarkers(html: string, occurrences: readonly PlaceholderOccurrence[]): string[] {
  // Reserve references at tokenization, before the tree drops duplicate attributes or ignored elements.
  // Replacing repeated placeholder names with distinct markers can make such attributes visible in that parse.
  const used = readHtml(html, false).tokenizer.referencedPrivateUse;
  for (const match of html.matchAll(/[\uE000-\uF8FF]/g)) used.add(match[0].charCodeAt(0));
  const free: string[] = [];
  for (let code = 0xe000; code <= 0xf8ff && free.length <= occurrences.length; code++) {
    if (!used.has(code)) free.push(String.fromCharCode(code));
  }
  const filler = free.pop();
  if (filler === undefined || free.length < occurrences.length) {
    throw new TweeTsError('Too many placeholders to analyze in this template.', [], { code: 'FORMAT_UNAVAILABLE' });
  }
  return occurrences.map((o, i) => (free[i] ?? '') + filler.repeat(o.innerEnd - o.innerStart - 1));
}

/** Where a marker was found in the tree. */
type MarkerPlace =
  | { readonly kind: 'text'; readonly parent: ParentNode; readonly inTemplate: boolean }
  | { readonly kind: 'comment'; readonly data: string }
  | {
      readonly kind: 'attribute';
      readonly element: HtmlElement;
      readonly name: string;
      readonly prefix: string | undefined;
      readonly value: string;
      readonly markerStart: number;
    }
  | { readonly kind: 'markup' };

function findMarkers(doc: HtmlDocument, markers: readonly string[]): Map<number, MarkerPlace> {
  const index = new Map(markers.map((marker, i) => [marker.charAt(0), i]));
  const found = new Map<number, MarkerPlace>();
  const scan = (text: string, place: MarkerPlace): void => {
    for (const match of text.matchAll(/[\uE000-\uF8FF]/g)) {
      const i = index.get(match[0]);
      if (i !== undefined && text.startsWith(markers[i] ?? '', match.index) && !found.has(i))
        found.set(i, place.kind === 'attribute' ? { ...place, markerStart: match.index } : place);
    }
  };
  for (const { node, inTemplate } of descendants(doc, true)) {
    if (isElement(node)) {
      scan(node.tagName, { kind: 'markup' });
      for (const attr of node.attrs) {
        scan(attr.name, { kind: 'markup' });
        scan(attr.value, {
          kind: 'attribute',
          element: node,
          name: attr.name,
          prefix: attr.prefix,
          value: attr.value,
          markerStart: 0,
        });
      }
    } else if ('value' in node) {
      const parent = node.parentNode;
      if (parent !== null) scan(node.value, { kind: 'text', parent, inTemplate });
    } else if ('data' in node) {
      scan(node.data, { kind: 'comment', data: node.data });
    } else {
      scan(`${node.name} ${node.publicId} ${node.systemId}`, { kind: 'markup' });
    }
  }
  return found;
}

/** URL attributes: their value is read as a URL. */
const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'action',
  'background',
  'cite',
  'codebase',
  'formaction',
  'href',
  'icon',
  'longdesc',
  'manifest',
  'ping',
  'poster',
  'src',
  'srcset',
  'usemap',
]);

/** Elements whose text is never decoded: shown as written. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set(['xmp', 'plaintext']);

/** The site of an occurrence whose marker is at `place`; script and style contexts are filled in later. */
function siteOf(
  html: string,
  place: MarkerPlace,
  occurrence: PlaceholderOccurrence,
  marker: string,
  quoteOf: (element: HtmlElement, name: string) => '"' | "'" | '',
  cdataBefore: (offset: number) => boolean,
): PlaceholderSite {
  const delimited =
    html.slice(occurrence.start, occurrence.innerStart) + marker + html.slice(occurrence.innerEnd, occurrence.end);
  // A delimiter right before or after a placeholder's name can only be read apart from it in a tag, so in a comment
  // or text it is read with it.
  if (place.kind === 'markup') return { context: { kind: 'markup' }, delimiters: 'split' };
  if (place.kind === 'comment') return { context: { kind: 'comment' }, delimiters: 'inside' };
  if (place.kind === 'text') return { context: textContext(place, occurrence, cdataBefore), delimiters: 'inside' };
  const { element, name, prefix, value } = place;
  // The browser decodes references before interpreting event code, CSS or srcdoc HTML. A single HTML
  // escape cannot preserve a value in those languages; report the unsupported context instead.
  if (prefix === undefined && (name.startsWith('on') || name === 'style' || name === 'srcdoc')) {
    return { context: { kind: 'nested-attribute', name }, delimiters: 'inside' };
  }
  const quote = quoteOf(element, prefix === undefined || prefix === '' ? name : `${prefix}:${name}`);
  const url = element.namespaceURI === HTML_NS ? URL_ATTRIBUTES.has(name) : name === 'href';
  const context: InsertionContext = { kind: 'attribute', quote, url };
  if (value.startsWith(delimited, place.markerStart - (occurrence.innerStart - occurrence.start)))
    return { context, delimiters: 'inside' };
  return {
    context,
    delimiters: value === marker && quote === '"' && delimited.startsWith('"') ? 'attribute' : 'split',
  };
}

/** The quote of an attribute value as written: `"`, `'` or none. */
function attributeQuote(html: string, element: HtmlElement, rawName: string): '"' | "'" | '' {
  const location = element.sourceCodeLocation?.attrs?.[rawName];
  if (location === undefined) return '';
  const afterName = html.slice(location.startOffset + rawName.length, location.endOffset);
  const quote = /^[\t\n\f\r ]*=[\t\n\f\r ]*(["'])/.exec(afterName)?.[1];
  return quote === '"' || quote === "'" ? quote : '';
}

/** The context of text: that of its parent element (script and style contexts are filled in later). */
function textContext(
  place: Extract<MarkerPlace, { kind: 'text' }>,
  occurrence: PlaceholderOccurrence,
  cdataBefore: (offset: number) => boolean,
): InsertionContext {
  const { parent } = place;
  // After a plaintext start tag the tokenizer reads the rest of the document as text, also where the tree builder
  // puts it into formatting elements it reopens inside the plaintext element.
  if (insidePlaintext(parent)) return { kind: 'raw-text', element: 'plaintext' };
  if (!isElement(parent)) return { kind: 'text', dropsLeadingNewline: false };
  if (parent.namespaceURI !== HTML_NS) {
    // SVG script/style text is code even outside CDATA: references are decoded before the language reads it.
    // Neither ordinary HTML escaping nor the HTML raw-text code escapers implement that extra decoding layer.
    if (parent.namespaceURI === htmlSpec.NS.SVG && (parent.tagName === 'script' || parent.tagName === 'style'))
      return { kind: 'svg-code', element: parent.tagName };
    return cdataBefore(occurrence.start)
      ? { kind: 'raw-text', element: parent.tagName }
      : { kind: 'text', dropsLeadingNewline: false };
  }
  const name = parent.tagName;
  // Script and style text get their own contexts (see `resolveCodeContexts()`).
  if (name === 'script' || name === 'style' || RAW_TEXT_ELEMENTS.has(name)) return { kind: 'raw-text', element: name };
  // The parser drops a line feed right after a `pre`, `listing` or `textarea` start tag.
  const first = parent.sourceCodeLocation?.startTag?.endOffset === occurrence.start;
  return { kind: 'text', dropsLeadingNewline: first && LEADING_NEWLINE_ELEMENTS.has(name) };
}

/** Whether `node` is, or is inside, an HTML plaintext element. */
function insidePlaintext(node: ParentNode): boolean {
  let current: ParentNode | null = node;
  while (current !== null && isElement(current)) {
    if (current.tagName === 'plaintext' && current.namespaceURI === HTML_NS) return true;
    current = current.parentNode;
  }
  return false;
}

/** Elements whose start tag the parser drops a line feed right after. */
const LEADING_NEWLINE_ELEMENTS: ReadonlySet<string> = new Set(['pre', 'listing', 'textarea']);

/**
 * Whether an offset lies in one of `sections` (in source order, not overlapping), as the tokenizer read them. Offsets
 * are asked in source order (that of the occurrences), so the search resumes where the previous one ended.
 */
function inCdataSection(sections: readonly CdataSection[]): (offset: number) => boolean {
  const iterator = sections.values();
  let current = iterator.next();
  return (offset) => {
    while (current.done !== true && current.value.end <= offset) current = iterator.next();
    return current.done !== true && current.value.start <= offset;
  };
}

/** The JavaScript MIME type essences (WHATWG MIME Sniffing), for which a script element holds a classic script. */
const JAVASCRIPT_TYPES: ReadonlySet<string> = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
]);

/** What a script element holds. */
type ScriptLanguage = 'classic' | 'module' | 'json' | 'data';

/** What a script element holds, from its `type` attribute (as HTML's "prepare the script element" reads it). */
function scriptLanguage(script: HtmlElement): ScriptLanguage {
  const type = attributeOf(script, 'type');
  const language = attributeOf(script, 'language');
  if (type === '' || (type === undefined && (language === undefined || language === ''))) return 'classic';
  return typeStringLanguage(type ?? `text/${language ?? ''}`);
}

/**
 * What a script element holds, from its script block's type string (HTML's "prepare the script element"): a
 * JavaScript MIME type essence (ASCII case-insensitive, without parameters) is a classic script, `module` a module
 * script, anything else a data block (`json` for a JSON type, which only template filling tells apart).
 */
function typeStringLanguage(type: string): ScriptLanguage {
  // HTML trims only ASCII whitespace, not JavaScript's broader trim() set. Walk the ends once:
  // an unanchored whitespace+$ retries every suffix of an internal run before a non-space (#496).
  let start = 0;
  let end = type.length;
  while (start < end && '\t\n\f\r '.includes(type.charAt(start))) start += 1;
  while (end > start && '\t\n\f\r '.includes(type.charAt(end - 1))) end -= 1;
  const typeString = type.slice(start, end).replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (JAVASCRIPT_TYPES.has(typeString)) return 'classic';
  if (typeString === 'module') return 'module';
  const essence = typeString.split(';')[0]?.trim() ?? '';
  return essence === 'application/json' || essence === 'text/json' || essence.endsWith('+json') ? 'json' : 'data';
}

/** A script that runs: classic (sloppy-mode) or module code, and its source text. */
export interface RunningScript {
  readonly kind: 'classic' | 'module';
  readonly code: string;
}

/** jQuery 3.7.1's `rscriptType`: the `type` of a script it runs when it inserts one. */
const JQUERY_SCRIPT_TYPE = /^$|^module$|\/(?:java|ecma)script/i;
/** jQuery 3.7.1's `rcleanScript`: the comment or CDATA wrapper it strips from a script before running it. */
const JQUERY_CLEAN_SCRIPT = /^\s*<!(?:\[CDATA\[|--)|(?:\]\]|--)>\s*$/g;

/** The element jQuery parses inserted HTML in (`innerHTML` of a `div`). */
const FRAGMENT_CONTEXT = defaultTreeAdapter.createElement('div', HTML_NS, []);

/** How one script element runs when jQuery inserts it, or `undefined` when its content does not run. */
function jQueryRuns(script: HtmlElement): RunningScript | undefined {
  // jQuery tests `node.type`, the raw attribute, and loads a script with a `src` rather than reading its
  // content (an SVG script has no `src` property; jQuery copies a non-empty `src` attribute, which the new
  // script then loads).
  const type = attributeOf(script, 'type') ?? '';
  const src = attributeOf(script, 'src');
  const html = script.namespaceURI === HTML_NS;
  if (!JQUERY_SCRIPT_TYPE.test(type) || (html ? src !== undefined : src !== undefined && src !== '')) {
    return undefined;
  }
  // DOMEval runs the content in a new script element with the old one's non-empty `type`, `src`, `nonce` and
  // `noModule` (not `language`); the browser decides by the type, and runs no classic script marked `nomodule`.
  const language = type === '' ? 'classic' : typeStringLanguage(type);
  const noModule = html && attributeOf(script, 'nomodule') !== undefined;
  switch (language) {
    case 'classic':
      return noModule ? undefined : { kind: 'classic', code: textContent(script).replace(JQUERY_CLEAN_SCRIPT, '') };
    case 'module':
      return { kind: 'module', code: textContent(script).replace(JQUERY_CLEAN_SCRIPT, '') };
    case 'json':
    case 'data':
      return undefined;
    default: {
      const _exhaustive: never = language;
      throw new Error(`unhandled script language: ${String(_exhaustive)}`);
    }
  }
}

/**
 * The scripts that run when jQuery 3.7.1 (which SugarCube 2 bundles) inserts `html`, as SugarCube inserts the
 * `<script>` markup of a passage, in document order. jQuery parses the HTML as `innerHTML` of a `div` (so the
 * element may end before the closing tag the markup was matched by, and other script elements may follow), and
 * runs each script element outside template contents whose `type` its filter accepts and that has no `src`; the
 * browser then runs it, or not, by HTML's script type rules. Content of a script that does not run, such as a
 * template (`type="text/template"`) or JSON, is not code.
 */
export function scriptsJQueryRuns(html: string): RunningScript[] {
  const fragment = parseHtmlFragment(html);
  const scripts: RunningScript[] = [];
  for (const { node } of descendants(fragment, false)) {
    const running = isElement(node) && node.tagName === 'script' ? jQueryRuns(node) : undefined;
    if (running !== undefined) scripts.push(running);
  }
  return scripts;
}

/**
 * What `htmlText` reads text after: a standards-mode document whose body holds a `div`, as a story's page holds the
 * element a passage is shown in. The `hr` turns the body's frameset-ok flag off, as content before that element does,
 * so a `<frameset>` start tag in the text is ignored. (A fragment parse would read the text in the same context, but
 * ends by moving every top-level node, one at a time, which takes time that grows with the square of their number.)
 */
const TEXT_CONTEXT = '<!DOCTYPE html><body><hr><div>';

/**
 * Elements whose text a browser never shows (the user agent style sheet hides them, or their content is not
 * rendered): their text is not the text `htmlText` reads.
 */
const UNSHOWN_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'script',
  'style',
  'title',
]);

/**
 * The SVG elements a browser renders, and what they hold: shapes, containers and text. The others render nothing of
 * what they hold (definitions, paint servers, metadata, animations), and neither does an element that SVG does not
 * define.
 */
const RENDERED_SVG_ELEMENTS: ReadonlySet<string> = new Set([
  'a',
  'circle',
  'ellipse',
  'foreignObject',
  'g',
  'image',
  'line',
  'path',
  'polygon',
  'polyline',
  'rect',
  'svg',
  'switch',
  'text',
  'textPath',
  'tspan',
  'use',
]);

/** SVG elements whose text is rendered inside a `text` element; `text` itself renders its text anywhere. */
const SVG_TEXT_CHILDREN: ReadonlySet<string> = new Set(['a', 'textPath', 'tspan']);

/** The MathML token elements, the only MathML elements that render their text. */
const MATHML_TOKEN_ELEMENTS: ReadonlySet<string> = new Set(['mi', 'mn', 'mo', 'ms', 'mtext']);

/**
 * What a browser does with the elements of a tree, for the text it shows: whether an element and what is in it can be
 * seen, whether text directly in it is laid out, and what kind of elements it renders.
 */
interface Display {
  /** The element is rendered (not hidden, not inside a hidden element or an element that renders no such child). */
  readonly visible: boolean;
  /** Text (other than white space between elements) directly in the element is laid out. */
  readonly text: boolean;
  /** The kinds of element it renders as its children (the others, such as an HTML element in MathML, are not). */
  readonly renders: ReadonlySet<htmlSpec.NS>;
  /** The element is an SVG text content element: a `text` element, or a `tspan`, `textPath` or `a` in one. */
  readonly svgText: boolean;
}

const ALL_NAMESPACES: ReadonlySet<htmlSpec.NS> = new Set([htmlSpec.NS.HTML, htmlSpec.NS.SVG, htmlSpec.NS.MATHML]);
const SVG_ONLY: ReadonlySet<htmlSpec.NS> = new Set([htmlSpec.NS.SVG]);
const MATHML_ONLY: ReadonlySet<htmlSpec.NS> = new Set([htmlSpec.NS.MATHML]);
/** MathML token elements render text, and HTML in it. */
const MATHML_AND_HTML: ReadonlySet<htmlSpec.NS> = new Set([htmlSpec.NS.MATHML, htmlSpec.NS.HTML]);

const ROOT_DISPLAY: Display = { visible: true, text: true, renders: ALL_NAMESPACES, svgText: false };

/** How a browser renders `element`, which lies in an element that is rendered as `parent`. */
function displayOf(element: HtmlElement, parent: Display): Display {
  const { tagName, namespaceURI } = element;
  const hidden =
    UNSHOWN_TEXT_ELEMENTS.has(tagName) ||
    (namespaceURI === HTML_NS && tagName === 'template') ||
    (namespaceURI === htmlSpec.NS.SVG && !RENDERED_SVG_ELEMENTS.has(tagName));
  const visible = parent.visible && !hidden && parent.renders.has(namespaceURI);
  switch (namespaceURI) {
    case htmlSpec.NS.SVG: {
      const svgText = tagName === 'text' || (SVG_TEXT_CHILDREN.has(tagName) && parent.svgText);
      const foreign = tagName === 'foreignObject';
      return { visible, text: svgText || foreign, renders: foreign ? ALL_NAMESPACES : SVG_ONLY, svgText };
    }
    case htmlSpec.NS.MATHML: {
      const token = MATHML_TOKEN_ELEMENTS.has(tagName);
      return { visible, text: token, renders: token ? MATHML_AND_HTML : MATHML_ONLY, svgText: false };
    }
    default:
      return { visible, text: true, renders: ALL_NAMESPACES, svgText: false };
  }
}

/**
 * The text a browser shows in the nodes `roots` (their descendants too, in tree order, not those in a `template`'s
 * content), as the reader of a page sees it: the text nodes whose element is rendered, with a space for each `br`
 * element. Text that is not white space must be laid out by its element, which an SVG or MathML element does not do for
 * most of its text; white space between elements always parts the words around it.
 */
function shownTextOf(roots: readonly ChildNode[]): string {
  const text: string[] = [];
  const stack: { readonly nodes: readonly ChildNode[]; at: number; readonly display: Display }[] = [
    { nodes: roots, at: 0, display: ROOT_DISPLAY },
  ];
  for (let level = stack[0]; level !== undefined; level = stack[stack.length - 1]) {
    const node = level.nodes[level.at];
    level.at += 1;
    if (node === undefined) {
      stack.pop();
    } else if (isElement(node)) {
      const display = displayOf(node, level.display);
      if (display.visible && node.namespaceURI === HTML_NS && node.tagName === 'br') text.push(' ');
      if (node.childNodes.length > 0) stack.push({ nodes: node.childNodes, at: 0, display });
    } else if (node.nodeName === '#text' && 'value' in node) {
      if (level.display.visible && (level.display.text || node.value.trim() === '')) text.push(node.value);
    }
  }
  return text.join('');
}

/**
 * The text an HTML parser reads from `html` in the content of a `div` element of a page (see `TEXT_CONTEXT`), as
 * `parseHtml()` reads a document, and a browser shows (see `shownTextOf`): the text of the tree it builds, in tree
 * order, with a space for each `br` element. Start and end tags, comments and doctypes give none, whatever their quoted
 * attribute values hold, and neither does a tag left open at the end, which the parser drops; a `<` that starts none
 * of them (`<3`, `a < b`) is text. A character reference gives the character it stands for. Left out:
 * - the text of `script`, `style`, `title`, `noscript` (read with scripting on), `noembed`, `noframes` and `iframe`
 *   elements and the content of a `template`; that of a `textarea` is read;
 * - in SVG, text outside a `text` element (and the `tspan`, `textPath` and `a` elements in one) or a
 *   `foreignObject`, and everything in an element SVG does not render (definitions, paint servers, metadata, animations:
 *   `defs`, `symbol`, `mask`, `title`, `set`…);
 * - in MathML, text outside a token element (`mi`, `mn`, `mo`, `ms`, `mtext`).
 * Styles and attributes such as `hidden` are not considered. The parser drops NUL characters in most places and the
 * line feed just after a `pre`, `listing` or `textarea` start tag. Throws an `HtmlNestingError` when elements nest
 * more than `MAX_HTML_DEPTH` deep, counting the `html`, `body` and `div` elements around the text.
 */
export function htmlText(html: string): string {
  return shownTextOf(afterContext(parseText(html)));
}

/** The document `html` makes after `TEXT_CONTEXT` (see `afterContext`). */
function parseText(html: string): HtmlDocument {
  return HtmlParser.parse(TEXT_CONTEXT + html, { scriptingEnabled: true, treeAdapter: depthLimitedTreeAdapter() });
}

/** The body of the page that `TEXT_CONTEXT` starts. */
function pageBody(document: HtmlDocument): HtmlElement | undefined {
  const page = childrenOf(document).find((node) => isHtmlElement(node, 'html'));
  return page === undefined ? undefined : childrenOf(page).find((node) => isHtmlElement(node, 'body'));
}

/** The `div` that `TEXT_CONTEXT` ends with, after its `hr`, in the document it starts. */
function contextDiv(document: HtmlDocument): HtmlElement | undefined {
  const div = childrenOf(pageBody(document) ?? document)[1];
  return div !== undefined && isHtmlElement(div, 'div') ? div : undefined;
}

/**
 * What the parser put in the page after `TEXT_CONTEXT`: the content of its `div`, and what follows the `div` in the
 * body if the text closed it.
 */
function afterContext(document: HtmlDocument): ChildNode[] {
  const body = pageBody(document);
  const div = contextDiv(document);
  return div === undefined || body === undefined ? [] : [...div.childNodes, ...childrenOf(body).slice(2)];
}

/**
 * What jQuery puts around HTML that starts with a table part, so that the part is parsed in its table (`wrapMap`):
 * the number of levels to go down to the elements the HTML makes, and the markup before and after it.
 */
const JQUERY_WRAPS: ReadonlyMap<string, readonly [levels: number, before: string, after: string]> = new Map([
  ['thead', [1, '<table>', '</table>']],
  ['tbody', [1, '<table>', '</table>']],
  ['tfoot', [1, '<table>', '</table>']],
  ['colgroup', [1, '<table>', '</table>']],
  ['caption', [1, '<table>', '</table>']],
  ['col', [2, '<table><colgroup>', '</colgroup></table>']],
  ['tr', [2, '<table><tbody>', '</tbody></table>']],
  ['td', [3, '<table><tbody><tr>', '</tr></tbody></table>']],
  ['th', [3, '<table><tbody><tr>', '</tr></tbody></table>']],
]);

/** A text node that is in no tree yet. */
function textNode(value: string, parentNode: ParentNode | null = null): DefaultTreeAdapterTypes.TextNode {
  return { nodeName: '#text', value, parentNode };
}

/**
 * The nodes jQuery 3 makes of HTML it appends to an element, as SugarCube's `<html>`, `<style>` and `<svg>` elements
 * do (`jQuery(fragment).append(html)`): HTML with no `<` and no character reference is one text node, as it is; HTML
 * that starts with a table part (the first tag in it is a `tr`, a `td`, a `col`…) is parsed inside a `table` (and a
 * `tbody`, a `tr`), and only the nodes under that wrapper are appended: text that the parser put before the table (a
 * `<tr>` followed by text) is lost; any other HTML is parsed in a `div`. Throws an `HtmlNestingError` when the elements
 * nest more than `MAX_HTML_DEPTH` deep.
 */
function appendedNodes(html: string): ChildNode[] {
  if (!/<|&#?\w+;/.test(html)) return [textNode(html)];
  const tag = /<([a-z][^/\0>\x20\t\r\n\f]*)/i.exec(html)?.[1]?.toLowerCase() ?? '';
  const [levels, before, after] = JQUERY_WRAPS.get(tag) ?? [0, '', ''];
  const document = parseText(before + html + after);
  if (levels === 0) return afterContext(document);
  // The elements go down `levels` as jQuery's `tmp.lastChild` takes them, from the `div` the text context ends with.
  let node: HtmlNode | undefined = contextDiv(document);
  for (let level = 0; level < levels && node !== undefined; level++) node = childrenOf(node).at(-1);
  return node === undefined ? [] : [...childrenOf(node)];
}

/**
 * The line feeds and character references in passage text: SugarCube's `lineBreak` pattern, and its
 * `htmlCharacterReference` pattern for a reference, `&`, a name or number, and `;`.
 */
const LINE_FEED_OR_REFERENCE_RE = /\n|&#?[0-9A-Za-z]{2,8};/g;

const referencedText = new Map<string, string>();

/** The character a character reference (see `LINE_FEED_OR_REFERENCE_RE`) stands for, as a parser reads it in a `div`. */
function referenceText(reference: string): string {
  let read = referencedText.get(reference);
  if (read === undefined) {
    read = childrenOf(parseFragment(FRAGMENT_CONTEXT, reference, { scriptingEnabled: true }))
      .map((node) => ('value' in node ? node.value : ''))
      .join('');
    referencedText.set(reference, read);
  }
  return read;
}

/** An element SugarCube's `htmlTag` parser makes from a start tag (see `createdElement`). */
interface CreatedElement {
  readonly name: string;
  readonly namespace: htmlSpec.NS;
}

const createdElements = new Map<string, Map<string, CreatedElement>>();

/** The per-context name cache, shared by attribute-quote and element-construction lookups. */
function contextCache<K, V>(
  cache: { get(key: K): Map<string, V> | undefined; set(key: K, value: Map<string, V>): unknown },
  key: K,
): Map<string, V> {
  let values = cache.get(key);
  if (values === undefined) {
    values = new Map();
    cache.set(key, values);
  }
  return values;
}

/**
 * The element SugarCube 2's `htmlTag` parser makes from a start tag `<name>` shown inside an element named `context`:
 * it sets the `innerHTML` of a new element of that name to the start tag, then takes the first child, the first child
 * of that, and so on, so the parser reads the tag in the context of the element around it. A start tag that gives no
 * node there (`<tr>` in a `div`: the parser ignores it) leaves the new element itself, a copy of the one around. The
 * same name gives different elements in different contexts (`<tr>` in a `table` gives a `tr`), and a `math` start tag
 * a MathML element.
 */
function createdElement(context: string, name: string): CreatedElement {
  // Keep the strings separate: a composite key copies/hashes a possibly very long parent name for every child,
  // including cache hits. The parent's own string is reused, so its hash is computed only once (#606).
  const children = contextCache(createdElements, context);
  let created = children.get(name);
  if (created === undefined) {
    const contextElement = defaultTreeAdapter.createElement(context, HTML_NS, []);
    let node: HtmlNode = parseFragment(contextElement, `<${name}>`, { scriptingEnabled: true });
    for (let child = childrenOf(node)[0]; child !== undefined; child = childrenOf(node)[0]) node = child;
    created = isElement(node)
      ? { name: node.tagName, namespace: node.namespaceURI }
      : { name: context, namespace: HTML_NS };
    children.set(name, created);
  }
  return created;
}

/**
 * A piece of passage markup in the order SugarCube's wikifier reads it, for `wikifiedText`:
 * - `text`: passage text, in which a line feed is a line break unless the element around it takes none (see
 *   `NO_LINE_BREAK_ELEMENTS`) and a character reference (with its `;`) gives the character it stands for;
 * - `link`: link markup, an `a` element with a label;
 * - `verbatim`: text SugarCube shows as it is, in a `span` element (`<nowiki>`);
 * - `nodes`: the nodes of HTML that SugarCube appends as it is (see `appendedNodes`; `parseAppended`);
 * - `start`: a start tag of an HTML element, by its name in lower case, and whether an end tag closes the element;
 * - `end`: an end tag that closes the innermost element opened.
 */
export type WikifiedPiece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string }
  | { readonly kind: 'verbatim'; readonly text: string }
  | { readonly kind: 'nodes'; readonly nodes: readonly ChildNode[] }
  | { readonly kind: 'start'; readonly name: string; readonly container: boolean }
  | { readonly kind: 'end' };

/**
 * Reads HTML that SugarCube appends to an element as it is (an `<html>`, `<style>` or `<svg>` element): the piece to
 * give `wikifiedText`, and the text it shows on its own. Throws an `HtmlNestingError` when the elements nest more than
 * `MAX_HTML_DEPTH` deep.
 */
export function parseAppended(html: string): { readonly piece: WikifiedPiece; readonly text: string } {
  const nodes = appendedNodes(html);
  return { piece: { kind: 'nodes', nodes }, text: shownTextOf(nodes) };
}

/**
 * The `htmlTag` parser's `nobrTags`: inside one of these elements, a line feed makes no line break (but one inside an
 * element of another name does again).
 */
const NO_LINE_BREAK_ELEMENTS: ReadonlySet<string> = new Set([
  'colgroup',
  'datalist',
  'dl',
  'figure',
  'meter',
  'ol',
  'optgroup',
  'picture',
  'progress',
  'ruby',
  'select',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
  'video',
]);

/** An element that is being filled, as SugarCube's wikifier fills it. */
interface OpenElement {
  readonly element: HtmlElement;
  /** Whether a line feed in it makes no line break. */
  readonly noLineBreak: boolean;
}

/**
 * The text a reader sees when SugarCube shows passage markup that is read as `pieces`: its wikifier makes the elements
 * one at a time, each from its own start tag (see `createdElement`), puts the text and the elements that follow into
 * it up to its end tag, and the nodes it makes of HTML it appends as they are, and shows the result (see
 * `shownTextOf`). A line feed becomes a `br` element, shown as a space, but in a table, list or similar element it
 * makes none. Nothing shows in an element a browser hides (`script`, `style`, `template`, `noscript`, `iframe`...), and
 * none of an HTML element in a `math` element shows, since SugarCube makes the elements in it HTML elements, which a
 * browser does not render there.
 *
 * Throws an `HtmlNestingError` when elements nest more than `MAX_HTML_DEPTH` deep, counting the `html`, `body` and
 * `div` elements a browser puts around them.
 */
export function wikifiedText(pieces: Iterable<WikifiedPiece>): string {
  const passage = defaultTreeAdapter.createElement('div', HTML_NS, []);
  const open: OpenElement[] = [];
  let into: HtmlElement = passage;
  let noLineBreak = false;
  const append = (node: ChildNode): void => {
    node.parentNode = into;
    into.childNodes.push(node);
  };
  const appendElement = (name: string, namespace: htmlSpec.NS): HtmlElement => {
    const element = defaultTreeAdapter.createElement(name, namespace, []);
    append(element);
    return element;
  };
  for (const piece of pieces) {
    switch (piece.kind) {
      case 'text': {
        let from = 0;
        for (const found of piece.text.matchAll(LINE_FEED_OR_REFERENCE_RE)) {
          if (found.index > from) append(textNode(piece.text.slice(from, found.index)));
          if (found[0] === '\n') {
            if (!noLineBreak) appendElement('br', HTML_NS);
          } else {
            append(textNode(referenceText(found[0])));
          }
          from = found.index + found[0].length;
        }
        if (from < piece.text.length) append(textNode(piece.text.slice(from)));
        break;
      }
      case 'link':
      case 'verbatim': {
        const holder = appendElement(piece.kind === 'link' ? 'a' : 'span', HTML_NS);
        holder.childNodes.push(textNode(piece.text, holder));
        break;
      }
      case 'nodes':
        for (const node of piece.nodes) append(node);
        break;
      case 'start': {
        const created = createdElement(into.tagName, piece.name);
        const element = appendElement(created.name, created.namespace);
        if (!piece.container) break;
        if (open.length + 3 >= MAX_HTML_DEPTH) throw new HtmlNestingError();
        noLineBreak = NO_LINE_BREAK_ELEMENTS.has(piece.name);
        open.push({ element, noLineBreak });
        into = element;
        break;
      }
      case 'end':
        open.pop();
        into = open[open.length - 1]?.element ?? passage;
        noLineBreak = open[open.length - 1]?.noLineBreak ?? false;
        break;
      default: {
        const _exhaustive: never = piece;
        throw new Error(`Unhandled piece: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }
  return shownTextOf(passage.childNodes);
}

/**
 * The attributes of the element that SugarCube 2's `htmlTag` parser makes from a start tag it matched in passage
 * markup (`startTag`): it sets the `innerHTML` of an element (a `div` here) to the start tag, then takes the first
 * child, the first child of that, and so on. A start tag that gives no node (such as `<td>` outside a table) leaves
 * the `div` itself, which has no attributes; one that gives a text node gives `undefined`. Names are as the browser
 * parses them: lower case, and of an attribute written twice only the first.
 */
export function wikifiedElementAttributes(startTag: string): ReadonlyMap<string, string> | undefined {
  let node: HtmlNode = parseHtmlFragment(startTag);
  for (let child = childrenOf(node)[0]; child !== undefined; child = childrenOf(node)[0]) node = child;
  if (node.nodeName === '#document-fragment') return new Map();
  if (!isElement(node)) return undefined;
  return new Map(
    node.attrs.map((attr) => [attr.prefix === undefined ? attr.name : `${attr.prefix}:${attr.name}`, attr.value]),
  );
}

/** A placeholder in the text of a script or style element: its site index, and its range in that text. */
interface CodeRange extends SourceRange {
  readonly index: number;
}

/** Fill in HTML script/style contexts once per element; SVG code is explicitly unsupported by textContext(). */
function resolveCodeContexts(
  html: string,
  occurrences: readonly PlaceholderOccurrence[],
  sites: readonly PlaceholderSite[],
  found: ReadonlyMap<number, MarkerPlace>,
): PlaceholderSite[] {
  // The text of a script or style element starts where its start tag ends.
  const byElement = new Map<HtmlElement, { readonly textStart: number; readonly ranges: CodeRange[] }>();
  for (const [index, place] of found) {
    if (place.kind !== 'text' || !isElement(place.parent) || place.parent.namespaceURI !== HTML_NS) continue;
    const textStart = place.parent.sourceCodeLocation?.startTag?.endOffset;
    const occurrence = occurrences[index];
    if (!CODE_ELEMENTS.has(place.parent.tagName) || textStart === undefined || occurrence === undefined) continue;
    const group = byElement.get(place.parent) ?? { textStart, ranges: [] };
    group.ranges.push({ index, start: occurrence.start - textStart, end: occurrence.end - textStart });
    byElement.set(place.parent, group);
  }
  const resolved = [...sites];
  for (const [element, { textStart, ranges }] of byElement) {
    const textEnd = element.sourceCodeLocation?.endTag?.startOffset ?? html.length;
    for (const { range, context } of codeContexts(element, html.slice(textStart, textEnd), ranges)) {
      const whole =
        (context.kind === 'script' || context.kind === 'json') && context.js.kind === 'string' && context.js.whole;
      const delimiters = whole ? 'string' : (sites[range.index]?.delimiters ?? 'split');
      resolved[range.index] = { context, delimiters };
    }
  }
  return resolved;
}

/** Elements whose text is code: script and style. */
const CODE_ELEMENTS: ReadonlySet<string> = new Set(['script', 'style']);

function codeContexts(
  element: HtmlElement,
  source: string,
  ranges: readonly CodeRange[],
): InContext<CodeRange, InsertionContext>[] {
  if (element.tagName === 'style') {
    return cssContexts(source, ranges).map(({ range, context: css }) => ({ range, context: { kind: 'style', css } }));
  }
  const language = scriptLanguage(element);
  if (language === 'data') return ranges.map((range) => ({ range, context: { kind: 'raw-text', element: 'script' } }));
  const module = language === 'module';
  const firstEscape = source.indexOf('<!--');
  const contexts = language === 'json' ? jsonContexts(source, ranges) : javaScriptContexts(source, ranges, module);
  return contexts.map(({ range, context: js }) => {
    const escapable = firstEscape !== -1 && firstEscape + 4 <= range.start;
    const context: InsertionContext =
      language === 'json' ? { kind: 'json', js, escapable } : { kind: 'script', module, js, escapable };
    return { range, context };
  });
}
