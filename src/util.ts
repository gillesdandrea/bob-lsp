/** The message of anything thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for a string with at least one character. */
export function isNonEmpty(value: string | undefined | null): value is string {
  return value !== undefined && value !== null && value !== "";
}

/** JSON.parse, typed as what it is: unknown. */
export function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}
