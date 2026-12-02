/** A file's symbols as a tree, found by name path, and the symbol around a position. */
import type { LspServer } from "./lsp/server.ts";
import { toUri } from "./lsp/server.ts";
import type {
  DocumentSymbol,
  Position,
  Range,
  SymbolInformation,
} from "./lsp/types.ts";
import { isNonEmpty } from "./util.ts";

/** A symbol of a file's outline, from either shape of answer to documentSymbol. */
export interface SymbolNode {
  name: string;
  kind: number;
  detail?: string;
  /** The whole symbol, body included. */
  range: Range;
  /** The names of the enclosing symbols, outermost first. */
  parents: string[];
  children: SymbolNode[];
}

const NO_RANGE: Range = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 0 },
};

function fromDocumentSymbol(
  symbol: DocumentSymbol,
  parents: string[]
): SymbolNode {
  // gopls lists a method at the top level as `(*T).Name`: T is its parent.
  const receiver = RECEIVER.exec(symbol.name)?.[1];
  const own = receiver === undefined ? parents : [...parents, receiver];
  return {
    name: symbol.name,
    kind: symbol.kind,
    detail: symbol.detail,
    range: symbol.range,
    parents: own,
    children: (symbol.children ?? []).map((child) =>
      fromDocumentSymbol(child, [...own, plainName(symbol.name)])
    ),
  };
}

/** `(*Stack[T]).Push` → `Stack`. */
const RECEIVER = /^\(\*?([\w.]+)(?:\[[^\]]*\])?\)\./u;

function fromSymbolInformation(symbol: SymbolInformation): SymbolNode {
  return {
    name: symbol.name,
    kind: symbol.kind,
    range: "range" in symbol.location ? symbol.location.range : NO_RANGE,
    parents: isNonEmpty(symbol.containerName) ? [symbol.containerName] : [],
    children: [],
  };
}

function before(a: Position, b: Position): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

function within(inner: Range, outer: Range): boolean {
  return !before(inner.start, outer.start) && !before(outer.end, inner.end);
}

/**
 * Flat answers (SymbolInformation) list every symbol at one level: nest
 * each inside the smallest earlier symbol whose range holds it, so that
 * name paths, depth and the enclosing symbol work as with nested answers.
 * A symbol no range holds keeps its containerName as parent.
 */
function nest(flat: SymbolNode[]): SymbolNode[] {
  const sorted = flat.toSorted((a, b) =>
    before(a.range.start, b.range.start)
      ? -1
      : before(b.range.start, a.range.start)
        ? 1
        : before(b.range.end, a.range.end)
          ? -1
          : 1
  );
  const roots: SymbolNode[] = [];
  const open: SymbolNode[] = [];
  for (const node of sorted) {
    while (
      open.length > 0 &&
      !within(node.range, open.at(-1)?.range ?? NO_RANGE)
    ) {
      open.pop();
    }
    const parent = open.at(-1);
    if (parent === undefined) {
      roots.push(node);
    } else {
      node.parents = [...parent.parents, plainName(parent.name)];
      parent.children.push(node);
    }
    open.push(node);
  }
  return roots;
}

export function toNodes(
  symbols: readonly (DocumentSymbol | SymbolInformation)[]
): SymbolNode[] {
  const flat = symbols.filter((symbol) => "location" in symbol);
  if (flat.length > 0 && flat.length === symbols.length) {
    return nest(flat.map(fromSymbolInformation));
  }
  return symbols.map((symbol) =>
    "location" in symbol
      ? fromSymbolInformation(symbol)
      : fromDocumentSymbol(symbol, [])
  );
}

/**
 * The outline of `file`. A file the server did not have open is opened for
 * the request and closed after it, so a search over many files does not
 * leave the server analysing all of them.
 */
export async function fileSymbols(
  server: LspServer,
  file: string,
  timeoutMs?: number
): Promise<SymbolNode[]> {
  const { exists } = await server.sync(file, { transient: true });
  if (!exists) {
    return [];
  }
  try {
    const symbols = await server.request<
      DocumentSymbol[] | SymbolInformation[] | null
    >(
      "textDocument/documentSymbol",
      { textDocument: { uri: toUri(file) } },
      timeoutMs
    );
    return toNodes(symbols ?? []);
  } finally {
    await server.closeTransient(file);
  }
}

/**
 * Every symbol of the tree, parents before their children.
 * @yields {SymbolNode} each symbol
 */
export function* allSymbols(nodes: SymbolNode[]): Generator<SymbolNode> {
  for (const node of nodes) {
    yield node;
    yield* allSymbols(node.children);
  }
}

export function namePathOf(node: SymbolNode): string {
  return [...node.parents, plainName(node.name)].join("/");
}

/**
 * A name as a name path spells it: without the signature some servers add
 * (`greet(name)`), the receiver gopls puts before a method (`(*T).Run`), or,
 * for a Rust impl block, only the type it is for (`impl Display for
 * Greeter` is `Greeter`), so that `Greeter/fmt` names its method.
 */
export function plainName(name: string): string {
  const implType = rustImplType(name);
  if (implType !== undefined) {
    return implType;
  }
  return name
    .replace(/^\([^)]*\)\./u, "")
    .replace(/\(.*$/su, "")
    .trim();
}

/** The end of the generic parameters that open `text` at `start`, nested ones included. */
function closingAngle(text: string, start: number): number {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "<") {
      depth += 1;
    } else if (text[index] === ">") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return text.length;
}

/**
 * The type of a rust-analyzer impl block's name: `impl Greeter`,
 * `impl fmt::Display for Greeter`, `impl<T: Display> Shout for Vec<T>`
 * give Greeter, Greeter and Vec. Undefined for any other name.
 */
function rustImplType(name: string): string | undefined {
  if (!/^impl\b/u.test(name)) {
    return undefined;
  }
  let rest = name.slice("impl".length);
  if (rest.startsWith("<")) {
    rest = rest.slice(closingAngle(rest, 0) + 1);
  }
  const target = / for (.+)$/su.exec(rest)?.[1] ?? rest;
  const withoutGenerics = target.slice(
    0,
    target.includes("<") ? target.indexOf("<") : undefined
  );
  const type = withoutGenerics
    .trim()
    .replace(/^&(?:'\w+\s+)?(?:mut\s+)?/u, "")
    .split("::")
    .at(-1);
  return type === undefined || type === "" ? undefined : type;
}

export interface NamePath {
  segments: string[];
  /** A leading `/` anchors the path at the top level of the file. */
  absolute: boolean;
}

export function parseNamePath(text: string): NamePath {
  const segments = text.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) {
    throw new Error(`"${text}" names no symbol`);
  }
  return { segments, absolute: text.startsWith("/") };
}

/**
 * True when the symbol's path ends with the name path: `method` matches any
 * symbol named method, `Class/method` one inside Class. With `substring`,
 * the last segment may match part of the name.
 */
export function matchesNamePath(
  node: SymbolNode,
  pattern: NamePath,
  substring: boolean
): boolean {
  const path = [...node.parents, node.name].map(plainName);
  const { segments, absolute } = pattern;
  if (
    absolute ? path.length !== segments.length : path.length < segments.length
  ) {
    return false;
  }
  const tail = path.slice(path.length - segments.length);
  return segments.every((segment, index) =>
    nameMatches(
      tail[index] ?? "",
      segment,
      substring && index === segments.length - 1
    )
  );
}

/** A plain name against one segment of a name path. */
export function nameMatches(
  name: string,
  segment: string,
  substring: boolean
): boolean {
  return substring ? name.includes(segment) : name === segment;
}

/** LSP ranges include their start and exclude their end. */
function contains(range: Range, position: Position): boolean {
  return !before(position, range.start) && before(position, range.end);
}

/** The innermost symbol whose range holds `position`. */
export function enclosingSymbol(
  nodes: SymbolNode[],
  position: Position
): SymbolNode | undefined {
  for (const node of nodes) {
    if (contains(node.range, position)) {
      return enclosingSymbol(node.children, position) ?? node;
    }
  }
  return undefined;
}

/** The 0-based last line of a range: an end at column 0 stops before its line. */
export function lastLine(range: Range): number {
  const { start, end } = range;
  return end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
}

/** `12` or `12-20`: the symbol's 1-based lines. */
export function lineSpan(range: Range): string {
  const first = range.start.line + 1;
  const last = lastLine(range) + 1;
  return first === last ? `${first}` : `${first}-${last}`;
}
