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
import { isNonEmpty } from "./util.ts";

export const OPERATIONS = [
  "goToDefinition",
  "goToImplementation",
  "findReferences",
  "hover",
  "documentSymbol",
  "workspaceSymbol",
  "incomingCalls",
  "outgoingCalls",
  "diagnostics",
] as const;

export type Operation = (typeof OPERATIONS)[number];

export const TOOL_NAME = "lsp";

export const TOOL_DESCRIPTION = `Code intelligence from the project's language servers (pyright, vtsls, rust-analyzer, gopls…). Read-only.

Prefer it to grep when you need to know what a name refers to, where it is defined or used, or what type it has: it follows imports, overloads and re-exports that text search misses.

Operations:
- goToDefinition, goToImplementation, findReferences, hover, incomingCalls, outgoingCalls: need filePath and a position. Give line (1-based) and either character (1-based) or symbol (the name on that line). With symbol and no line, the first occurrence of the name in the file is used.
- documentSymbol: the outline of filePath.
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
};

export interface ToolInput {
  operation: Operation;
  filePath: string;
  line?: number;
  character?: number;
  symbol?: string;
  query?: string;
}

const MAX_RESULTS = 100;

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

  async line(path: string, line: number): Promise<string> {
    let lines = this.files.get(path);
    if (lines === undefined) {
      lines = readFile(path, "utf-8")
        .then((text) => text.split("\n"))
        .catch(() => null);
      this.files.set(path, lines);
    }
    const text = (await lines)?.[line]?.trim() ?? "";
    return text.length > 120 ? `${text.slice(0, 117)}…` : text;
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
    const symbols = await server.request<
      DocumentSymbol[] | SymbolInformation[] | null
    >("textDocument/documentSymbol", { textDocument });
    const lines = outline(symbols ?? [], formatter);
    return lines.length === 0 ? "No symbols." : lines.join("\n");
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
      return await formatter.locations(
        await server.request("textDocument/references", {
          ...position,
          context: { includeDeclaration: true },
        }),
        "No references found."
      );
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
