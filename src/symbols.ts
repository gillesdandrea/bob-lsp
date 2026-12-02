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
  return {
    name: symbol.name,
    kind: symbol.kind,
    detail: symbol.detail,
    range: symbol.range,
    parents,
    children: (symbol.children ?? []).map((child) =>
      fromDocumentSymbol(child, [...parents, symbol.name])
    ),
  };
}

/** Flat answers (SymbolInformation) name the container instead of nesting: keep it as the parent. */
function fromSymbolInformation(symbol: SymbolInformation): SymbolNode {
  return {
    name: symbol.name,
    kind: symbol.kind,
    range: "range" in symbol.location ? symbol.location.range : NO_RANGE,
    parents: isNonEmpty(symbol.containerName) ? [symbol.containerName] : [],
    children: [],
  };
}

export function toNodes(
  symbols: readonly (DocumentSymbol | SymbolInformation)[]
): SymbolNode[] {
  return symbols.map((symbol) =>
    "location" in symbol
      ? fromSymbolInformation(symbol)
      : fromDocumentSymbol(symbol, [])
  );
}

/** The outline of `file`, which the server opens first. */
export async function fileSymbols(
  server: LspServer,
  file: string
): Promise<SymbolNode[]> {
  const { exists } = await server.sync(file);
  if (!exists) {
    return [];
  }
  const symbols = await server.request<
    DocumentSymbol[] | SymbolInformation[] | null
  >("textDocument/documentSymbol", { textDocument: { uri: toUri(file) } });
  return toNodes(symbols ?? []);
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
  return [...node.parents, node.name].join("/");
}

/**
 * A name as a name path spells it: without the signature some servers add
 * (`greet(name)`), or the receiver gopls puts before a method (`(*T).Run`).
 */
function plainName(name: string): string {
  return name
    .replace(/^\([^)]*\)\./u, "")
    .replace(/\(.*$/su, "")
    .trim();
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
  return segments.every((segment, index) => {
    const name = tail[index] ?? "";
    const last = index === segments.length - 1;
    return last && substring ? name.includes(segment) : name === segment;
  });
}

function contains(range: Range, position: Position): boolean {
  const { start, end } = range;
  const afterStart =
    position.line > start.line ||
    (position.line === start.line && position.character >= start.character);
  const beforeEnd =
    position.line < end.line ||
    (position.line === end.line && position.character <= end.character);
  return afterStart && beforeEnd;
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

/** `12` or `12-20`: the symbol's 1-based lines. */
export function lineSpan(range: Range): string {
  const { start, end } = range;
  return start.line === end.line
    ? `${start.line + 1}`
    : `${start.line + 1}-${end.line + 1}`;
}
