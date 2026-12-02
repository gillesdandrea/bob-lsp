import { DiagnosticSeverity } from "./lsp/types.ts";
import type { Diagnostic } from "./lsp/types.ts";
import { displayPath } from "./paths.ts";

const SEVERITY_NAMES = ["", "error", "warning", "info", "hint"];

/** Diagnostics without a severity count as errors, as LSP clients usually treat them. */
export function severityOf(diagnostic: Diagnostic): number {
  return diagnostic.severity ?? DiagnosticSeverity.Error;
}

/** Identity of a diagnostic apart from its position, which an edit above it shifts. */
function keyOf(diagnostic: Diagnostic): string {
  return [
    severityOf(diagnostic),
    diagnostic.source ?? "",
    diagnostic.code ?? "",
    diagnostic.message,
  ].join("\u0000");
}

/**
 * The diagnostics in `after` that `before` did not have. Matching ignores
 * positions, so an error that only moved is not new; each one in `before`
 * accounts for one identical one in `after`.
 */
export function newDiagnostics(
  before: Diagnostic[],
  after: Diagnostic[]
): Diagnostic[] {
  const counts = new Map<string, number>();
  for (const diagnostic of before) {
    const key = keyOf(diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const added: Diagnostic[] = [];
  for (const diagnostic of after) {
    const key = keyOf(diagnostic);
    const count = counts.get(key) ?? 0;
    if (count > 0) {
      counts.set(key, count - 1);
    } else {
      added.push(diagnostic);
    }
  }
  return added;
}

/** Errors, and warnings when asked for, in file order. */
export function reportable(
  diagnostics: Diagnostic[],
  includeWarnings: boolean
): Diagnostic[] {
  const worst = includeWarnings
    ? DiagnosticSeverity.Warning
    : DiagnosticSeverity.Error;
  return diagnostics
    .filter((diagnostic) => severityOf(diagnostic) <= worst)
    .toSorted(
      (a, b) =>
        a.range.start.line - b.range.start.line ||
        a.range.start.character - b.range.start.character
    );
}

/** `src/a.ts:12:5 error [ts 2304]: Cannot find name 'x'.` with 1-based positions. */
export function formatDiagnostic(
  workspace: string,
  path: string,
  diagnostic: Diagnostic
): string {
  const { line, character } = diagnostic.range.start;
  const severity = SEVERITY_NAMES[severityOf(diagnostic)] ?? "error";
  const origin = [diagnostic.source, diagnostic.code]
    .filter((part) => part !== undefined && part !== "")
    .join(" ");
  const message = diagnostic.message.split("\n")[0] ?? "";
  return `${displayPath(workspace, path)}:${line + 1}:${character + 1} ${severity}${origin ? ` [${origin}]` : ""}: ${message}`;
}

export function formatDiagnostics(
  workspace: string,
  path: string,
  diagnostics: Diagnostic[],
  max: number
): string[] {
  const lines = diagnostics
    .slice(0, max)
    .map((d) => formatDiagnostic(workspace, path, d));
  if (diagnostics.length > max) {
    lines.push(`… and ${diagnostics.length - max} more`);
  }
  return lines;
}
