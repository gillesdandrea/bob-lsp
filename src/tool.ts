import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { z } from "zod";

import { formatDiagnostics } from "./diagnostics.ts";
import type { LspManager } from "./lsp/manager.ts";
import { fromUri, toUri } from "./lsp/server.ts";
import type { LspServer } from "./lsp/server.ts";
import { symbolKind } from "./lsp/types.ts";
import type {
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  DocumentSymbol,
  Hover,
  Location,
  LocationLink,
  MarkedString,
  Position,
  Range,
  SymbolInformation,
} from "./lsp/types.ts";
import { displayPath, resolveFile } from "./paths.ts";
import {
  allSymbols,
  enclosingSymbol,
  fileSymbols,
  lastLine,
  lineSpan,
  matchesNamePath,
  nameMatches,
  namePathOf,
  parseNamePath,
  plainName,
} from "./symbols.ts";
import type { NamePath, SymbolNode } from "./symbols.ts";
import { isNonEmpty } from "./util.ts";

export const OPERATIONS = [
  "goToDefinition",
  "goToImplementation",
  "findReferences",
  "hover",
  "documentSymbol",
  "workspaceSymbol",
  "findSymbol",
  "incomingCalls",
  "outgoingCalls",
  "diagnostics",
] as const;

export type Operation = (typeof OPERATIONS)[number];

export const TOOL_NAME = "lsp";

export const TOOL_DESCRIPTION = `Code intelligence from the project's language servers (pyright, vtsls, rust-analyzer, gopls…). Read-only.

Prefer it to grep when you need to know what a name refers to, where it is defined or used, or what type it has: it follows imports, overloads and re-exports that text search misses.

Operations:
- goToDefinition, goToImplementation, findReferences, hover, incomingCalls, outgoingCalls: need filePath and a position. Give line (1-based) and either character (1-based) or symbol (the name on that line). With symbol and no line, the first occurrence of the name in the file is used. findReferences groups the references by the symbol that contains each one.
- documentSymbol: the outline of filePath. depth 0 lists the top-level symbols only; use it first on an unfamiliar file.
- findSymbol: the symbols matching namePath, a name or a path of enclosing names such as Class/method, in filePath; with workspace true, in the whole project (filePath then picks the language). depth adds children, includeBody adds the source, substringMatching lets the last name match part of a name.
- workspaceSymbol: symbols matching query, from the language server of filePath (any file of that language).
- diagnostics: errors and warnings in filePath now.

Results use paths relative to the workspace and 1-based line:column positions.`;

export const toolInput = {
  operation: z.enum(OPERATIONS).describe("What to look up."),
  filePath: z
    .string()
    .describe("The file, absolute or relative to the workspace."),
  line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("1-based line of the position."),
  character: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("1-based column of the position, in characters."),
  symbol: z
    .string()
    .optional()
    .describe(
      "The name at the position, instead of character; alone, its first occurrence in the file."
    ),
  query: z
    .string()
    .optional()
    .describe("For workspaceSymbol: the name or prefix to search for."),
  namePath: z
    .string()
    .optional()
    .describe(
      "For findSymbol: a name, or enclosing names and the name such as Class/method. A leading / anchors it at the top level of the file."
    ),
  depth: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Levels of children to show: for documentSymbol all by default, 0 for top-level symbols only; for findSymbol none by default."
    ),
  includeBody: z
    .boolean()
    .optional()
    .describe("For findSymbol: also return each symbol's source."),
  substringMatching: z
    .boolean()
    .optional()
    .describe(
      "For findSymbol: the last name of namePath may match part of a name."
    ),
  workspace: z
    .boolean()
    .optional()
    .describe(
      "For findSymbol: search the whole project, with the language server of filePath, instead of filePath alone."
    ),
};

export interface ToolInput {
  operation: Operation;
  filePath: string;
  line?: number;
  character?: number;
  symbol?: string;
  query?: string;
  namePath?: string;
  depth?: number;
  includeBody?: boolean;
  substringMatching?: boolean;
  workspace?: boolean;
}

const MAX_RESULTS = 100;
/** findSymbol: the most symbols one answer shows, and the most files a project search opens. */
const MAX_MATCHES = 20;
const MAX_SEARCH_FILES = 20;
/** The longest body findSymbol returns, in lines. */
const MAX_BODY_LINES = 200;
/** findReferences: the most files whose outline is read to group references. */
const MAX_GROUPED_FILES = 30;
/** Outlines read for findSymbol and findReferences: how many at once, and how long each may take. */
const OUTLINE_CONCURRENCY = 6;
const OUTLINE_TIMEOUT_MS = 5000;

/** A problem with the request itself, reported to the model as a tool error. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

const escapeRegExp = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** The column of `symbol` on `text` (a line), preferring a whole-word match. */
function columnOf(text: string, symbol: string): number {
  const word = wordColumn(text, symbol);
  return word === -1 ? text.indexOf(symbol) : word;
}

/** The column of `symbol` as a whole word on `text`, or -1. */
function wordColumn(text: string, symbol: string): number {
  const word = new RegExp(
    `(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`,
    "u"
  ).exec(text);
  return word === null ? -1 : word.index;
}

/** The 0-based position the input points at. */
export function resolvePosition(text: string, input: ToolInput): Position {
  const lines = text.split("\n");
  if (input.line === undefined) {
    if (!isNonEmpty(input.symbol)) {
      throw new ToolError(`${input.operation} needs line, or symbol`);
    }
    // A whole word anywhere in the file wins over a part of a longer name.
    for (const find of [
      wordColumn,
      (text: string, symbol: string) => text.indexOf(symbol),
    ]) {
      for (const [index, line] of lines.entries()) {
        const column = find(line, input.symbol);
        if (column !== -1) {
          return { line: index, character: column };
        }
      }
    }
    throw new ToolError(
      `"${input.symbol}" does not occur in ${input.filePath}`
    );
  }
  const line = lines[input.line - 1];
  if (line === undefined) {
    throw new ToolError(
      `${input.filePath} has ${lines.length} lines; line ${input.line} is past the end`
    );
  }
  if (input.character !== undefined) {
    return { line: input.line - 1, character: input.character - 1 };
  }
  if (isNonEmpty(input.symbol)) {
    const column = columnOf(line, input.symbol);
    if (column < 0) {
      throw new ToolError(
        `"${input.symbol}" does not occur on line ${input.line} of ${input.filePath}`
      );
    }
    return { line: input.line - 1, character: column };
  }
  return {
    line: input.line - 1,
    character: line.length - line.trimStart().length,
  };
}

/** Reads the source lines that results point at, each file once. */
class Sources {
  private readonly files = new Map<string, Promise<string[] | null>>();

  private async lines(path: string): Promise<string[] | null> {
    let lines = this.files.get(path);
    if (lines === undefined) {
      lines = readFile(path, "utf-8")
        .then((text) => text.split(/\r?\n/u))
        .catch(() => null);
      this.files.set(path, lines);
    }
    return await lines;
  }

  async line(path: string, line: number): Promise<string> {
    const text = (await this.lines(path))?.[line]?.trim() ?? "";
    return text.length > 120 ? `${text.slice(0, 117)}…` : text;
  }

  /**
   * The source of `range`, whole lines, at most MAX_BODY_LINES of them, in
   * a fence longer than any run of backticks inside.
   */
  async body(path: string, range: Range): Promise<string[]> {
    const all = (await this.lines(path)) ?? [];
    const lines = all.slice(range.start.line, lastLine(range) + 1);
    const shown = lines.slice(0, MAX_BODY_LINES);
    const cut =
      lines.length > shown.length
        ? [`… ${lines.length - shown.length} more lines`]
        : [];
    const longest = Math.max(
      0,
      ...shown.flatMap((line) =>
        (line.match(/`+/gu) ?? []).map((run) => run.length)
      )
    );
    const fence = "`".repeat(Math.max(3, longest + 1));
    return [fence, ...shown, ...cut, fence];
  }
}

class Formatter {
  readonly workspace: string;
  readonly sources = new Sources();

  constructor(workspace: string) {
    this.workspace = workspace;
  }

  at(uri: string, range: Range): string {
    return `${displayPath(this.workspace, fromUri(uri))}:${range.start.line + 1}:${range.start.character + 1}`;
  }

  async location(uri: string, range: Range): Promise<string> {
    const source = await this.sources.line(fromUri(uri), range.start.line);
    return `${this.at(uri, range)}${source ? `: ${source}` : ""}`;
  }

  async locations(
    result: Location | Location[] | LocationLink[] | null,
    empty: string
  ): Promise<string> {
    const list =
      result === null ? [] : Array.isArray(result) ? result : [result];
    if (list.length === 0) {
      return empty;
    }
    const lines = await Promise.all(
      list
        .slice(0, MAX_RESULTS)
        .map(async (item) =>
          "targetUri" in item
            ? await this.location(item.targetUri, item.targetSelectionRange)
            : await this.location(item.uri, item.range)
        )
    );
    return [...lines, ...more(list.length)].join("\n");
  }
}

function more(count: number): string[] {
  return count > MAX_RESULTS ? [`… and ${count - MAX_RESULTS} more`] : [];
}

function hoverText(hover: Hover | null): string {
  if (!hover) {
    return "";
  }
  const parts: (MarkedString | { kind: string; value: string })[] =
    Array.isArray(hover.contents) ? hover.contents : [hover.contents];
  return parts
    .map((part) => {
      if (typeof part === "string") {
        return part;
      }
      return "language" in part
        ? `\`\`\`${part.language}\n${part.value}\n\`\`\``
        : part.value;
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function isSymbolInformation(
  symbol: DocumentSymbol | SymbolInformation
): symbol is SymbolInformation {
  return "location" in symbol;
}

function outline(
  symbols: readonly (DocumentSymbol | SymbolInformation)[],
  formatter: Formatter
): string[] {
  const lines: string[] = [];
  const walk = (list: DocumentSymbol[], depth: number) => {
    for (const symbol of list) {
      const { start, end } = symbol.range;
      const span =
        start.line === end.line
          ? `${start.line + 1}`
          : `${start.line + 1}-${end.line + 1}`;
      const detail = isNonEmpty(symbol.detail) ? ` ${symbol.detail}` : "";
      lines.push(
        `${"  ".repeat(depth)}${symbolKind(symbol.kind)} ${symbol.name}${detail} (${span})`
      );
      walk(symbol.children ?? [], depth + 1);
    }
  };
  for (const symbol of symbols) {
    if (isSymbolInformation(symbol)) {
      const where =
        "range" in symbol.location
          ? formatter.at(symbol.location.uri, symbol.location.range)
          : "";
      const container = isNonEmpty(symbol.containerName)
        ? ` in ${symbol.containerName}`
        : "";
      lines.push(
        `${symbolKind(symbol.kind)} ${symbol.name}${container} ${where}`.trimEnd()
      );
    } else {
      walk([symbol], 0);
    }
  }
  return lines;
}

/** The outline, `depth` levels of children below the given symbols. */
function symbolTree(nodes: SymbolNode[], depth: number, level = 0): string[] {
  return nodes.flatMap((node) => {
    const detail = isNonEmpty(node.detail) ? ` ${node.detail}` : "";
    const line = `${"  ".repeat(level)}${symbolKind(node.kind)} ${node.name}${detail} (${lineSpan(node.range)})`;
    return [
      line,
      ...(depth > 0 ? symbolTree(node.children, depth - 1, level + 1) : []),
    ];
  });
}

/** Runs `task` on every item, at most `limit` at a time, keeping the order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  const queue = [...items.entries()];
  const worker = async () => {
    for (
      let entry = queue.shift();
      entry !== undefined;
      entry = queue.shift()
    ) {
      const [index, item] = entry;
      results[index] = await task(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

/** A file's outline, or undefined when the server could not give it in time. */
async function outlineOrNothing(
  server: LspServer,
  file: string
): Promise<SymbolNode[] | undefined> {
  try {
    return await fileSymbols(server, file, OUTLINE_TIMEOUT_MS);
  } catch {
    return undefined;
  }
}

/**
 * The files a project search looks in: `first`, then those where the
 * server knows a symbol whose name matches the last segment of the path.
 * Servers match loosely (`run` also finds `rerun`), so near matches are
 * dropped before the cap, or they could crowd out the exact one.
 */
export function searchFiles(
  symbols: SymbolInformation[],
  pattern: NamePath,
  substring: boolean,
  first: string
): { files: string[]; dropped: number } {
  const last = pattern.segments.at(-1) ?? "";
  const files = [
    ...new Set([
      first,
      ...symbols
        .filter((symbol) =>
          nameMatches(plainName(symbol.name), last, substring)
        )
        .map((symbol) => fromUri(symbol.location.uri)),
    ]),
  ];
  return {
    files: files.slice(0, MAX_SEARCH_FILES),
    dropped: Math.max(0, files.length - MAX_SEARCH_FILES),
  };
}

async function findSymbol(
  server: LspServer,
  formatter: Formatter,
  file: string,
  input: ToolInput
): Promise<string> {
  if (!isNonEmpty(input.namePath)) {
    throw new ToolError("findSymbol needs namePath, such as Class/method");
  }
  const pattern = parseNamePath(input.namePath);
  const substring = input.substringMatching === true;
  let files = [file];
  let dropped = 0;
  if (input.workspace === true) {
    const symbols =
      (await server.request<SymbolInformation[] | null>("workspace/symbol", {
        query: pattern.segments.at(-1) ?? "",
      })) ?? [];
    ({ files, dropped } = searchFiles(symbols, pattern, substring, file));
  }
  const outlines = await mapLimit(files, OUTLINE_CONCURRENCY, async (path) => ({
    path,
    nodes: await outlineOrNothing(server, path),
  }));
  const found: { file: string; node: SymbolNode }[] = [];
  const unread: string[] = [];
  for (const { path, nodes } of outlines) {
    if (nodes === undefined) {
      unread.push(displayPath(formatter.workspace, path));
      continue;
    }
    for (const node of allSymbols(nodes)) {
      if (matchesNamePath(node, pattern, substring)) {
        found.push({ file: path, node });
      }
    }
  }
  const notes = [
    ...(unread.length > 0
      ? [`Could not read the outline of ${unread.join(", ")}.`]
      : []),
    ...(dropped > 0
      ? [
          `Searched ${MAX_SEARCH_FILES} files; ${dropped} more hold a matching name.`,
        ]
      : []),
  ];
  if (found.length === 0) {
    const where =
      input.workspace === true
        ? "in the project"
        : `in ${displayPath(formatter.workspace, file)}`;
    return [`No symbol matches "${input.namePath}" ${where}.`, ...notes].join(
      "\n"
    );
  }
  const sections = await Promise.all(
    found.slice(0, MAX_MATCHES).map(async ({ file: path, node }) => {
      const head = `${symbolKind(node.kind)} ${namePathOf(node)} (${displayPath(formatter.workspace, path)}:${lineSpan(node.range)})`;
      const depth = input.depth ?? 0;
      const children = depth > 0 ? symbolTree(node.children, depth - 1, 1) : [];
      const body =
        input.includeBody === true
          ? await formatter.sources.body(path, node.range)
          : [];
      return [head, ...children, ...body].join("\n");
    })
  );
  const rest =
    found.length > MAX_MATCHES
      ? [`… and ${found.length - MAX_MATCHES} more`]
      : [];
  return [...sections, ...rest, ...notes].join("\n\n");
}

/**
 * The references grouped by file, then by the symbol that contains each
 * one: the referencing symbols. The outlines are read a few at a time,
 * with a short timeout; references in a file past MAX_GROUPED_FILES, or
 * whose outline could not be read, are listed as not grouped.
 */
async function groupedReferences(
  server: LspServer,
  formatter: Formatter,
  references: Location[]
): Promise<string> {
  const byFile = new Map<string, Location[]>();
  for (const reference of references.slice(0, MAX_RESULTS)) {
    const path = fromUri(reference.uri);
    byFile.set(path, [...(byFile.get(path) ?? []), reference]);
  }
  const paths = [...byFile.keys()];
  const outlines = await mapLimit(
    paths.slice(0, MAX_GROUPED_FILES),
    OUTLINE_CONCURRENCY,
    async (path) => await outlineOrNothing(server, path)
  );
  const lines: string[] = [];
  for (const [index, path] of paths.entries()) {
    lines.push(displayPath(formatter.workspace, path));
    const nodes = outlines[index];
    const groups = new Map<SymbolNode | "top" | "ungrouped", Location[]>();
    for (const ref of byFile.get(path) ?? []) {
      const owner =
        nodes === undefined
          ? "ungrouped"
          : (enclosingSymbol(nodes, ref.range.start) ?? "top");
      groups.set(owner, [...(groups.get(owner) ?? []), ref]);
    }
    for (const [owner, group] of groups) {
      lines.push(
        owner === "ungrouped"
          ? "  (not grouped)"
          : owner === "top"
            ? "  (top level)"
            : `  ${symbolKind(owner.kind)} ${namePathOf(owner)} (${lineSpan(owner.range)})`
      );
      for (const ref of group) {
        const source = await formatter.sources.line(path, ref.range.start.line);
        const at = `${ref.range.start.line + 1}:${ref.range.start.character + 1}`;
        lines.push(`    ${at}${source === "" ? "" : `: ${source}`}`);
      }
    }
  }
  return [...lines, ...more(references.length)].join("\n");
}

async function callHierarchy(
  server: LspServer,
  formatter: Formatter,
  position: { textDocument: { uri: string }; position: Position },
  direction: "incomingCalls" | "outgoingCalls"
): Promise<string> {
  const items = await server.request<CallHierarchyItem[] | null>(
    "textDocument/prepareCallHierarchy",
    position
  );
  const item = items?.[0];
  if (!item) {
    return "No callable symbol at that position.";
  }
  const calls = await server.request<
    (CallHierarchyIncomingCall | CallHierarchyOutgoingCall)[] | null
  >(`callHierarchy/${direction}`, { item });
  const head = `${symbolKind(item.kind)} ${item.name} (${formatter.at(item.uri, item.selectionRange)})`;
  if (!calls || calls.length === 0) {
    return `${head}: no ${direction === "incomingCalls" ? "callers" : "calls"} found.`;
  }
  const lines = calls.slice(0, MAX_RESULTS).map((call) => {
    const other = "from" in call ? call.from : call.to;
    const sites = call.fromRanges
      .map((range) => range.start.line + 1)
      .join(", ");
    return `${symbolKind(other.kind)} ${other.name} ${formatter.at(other.uri, other.selectionRange)}${sites ? ` (call lines ${sites})` : ""}`;
  });
  const label = direction === "incomingCalls" ? "called by" : "calls";
  return [`${head} ${label}:`, ...lines, ...more(calls.length)].join("\n");
}

/** Runs one `lsp` tool call and returns its text. */
export async function runTool(
  manager: LspManager,
  input: ToolInput
): Promise<string> {
  const workspace = manager.workspace;
  const file = resolveFile(workspace, input.filePath);
  const formatter = new Formatter(workspace);

  if (!existsSync(file)) {
    throw new ToolError(`${input.filePath} does not exist`);
  }

  if (input.operation === "diagnostics") {
    const { items, served } = await manager.diagnostics(
      file,
      manager.config.diagnostics.timeoutMs
    );
    if (!served) {
      // Explains why: no server for the file type, no project root, or not installed.
      await manager.primary(file);
      throw new ToolError(
        `no language server could check ${input.filePath}; see the bridge's log`
      );
    }
    return items.length === 0
      ? `No diagnostics in ${displayPath(workspace, file)}.`
      : formatDiagnostics(workspace, file, items, MAX_RESULTS).join("\n");
  }

  const server = await manager.primary(file);
  const { exists } = await server.sync(file);
  if (!exists) {
    throw new ToolError(`${input.filePath} does not exist`);
  }
  await server.ready();
  const textDocument = { uri: toUri(file) };

  if (input.operation === "documentSymbol") {
    const lines = symbolTree(
      await fileSymbols(server, file),
      input.depth ?? Number.POSITIVE_INFINITY
    );
    return lines.length === 0 ? "No symbols." : lines.join("\n");
  }
  if (input.operation === "findSymbol") {
    return await findSymbol(server, formatter, file, input);
  }
  if (input.operation === "workspaceSymbol") {
    if (input.query === undefined) {
      throw new ToolError("workspaceSymbol needs query");
    }
    const symbols = await server.request<SymbolInformation[] | null>(
      "workspace/symbol",
      { query: input.query }
    );
    const list = symbols ?? [];
    const lines = outline(list.slice(0, MAX_RESULTS), formatter);
    return lines.length === 0
      ? `No symbols match "${input.query}".`
      : [...lines, ...more(list.length)].join("\n");
  }

  const text = await readFile(file, "utf-8");
  const position = { textDocument, position: resolvePosition(text, input) };

  switch (input.operation) {
    case "goToDefinition": {
      return await formatter.locations(
        await server.request("textDocument/definition", position),
        "No definition found."
      );
    }
    case "goToImplementation": {
      return await formatter.locations(
        await server.request("textDocument/implementation", position),
        "No implementation found."
      );
    }
    case "findReferences": {
      const references = await server.request<Location[] | null>(
        "textDocument/references",
        { ...position, context: { includeDeclaration: true } }
      );
      return references === null || references.length === 0
        ? "No references found."
        : await groupedReferences(server, formatter, references);
    }
    case "hover": {
      return (
        hoverText(
          await server.request<Hover | null>("textDocument/hover", position)
        ) || "No information at that position."
      );
    }
    case "incomingCalls":
    case "outgoingCalls": {
      return await callHierarchy(server, formatter, position, input.operation);
    }
    default: {
      throw new ToolError(`unknown operation ${input.operation as string}`);
    }
  }
}
