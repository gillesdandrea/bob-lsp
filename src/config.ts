import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { CATALOG } from "./catalog.ts";
import type { ServerDef } from "./catalog.ts";
import { errorMessage } from "./util.ts";

export const CONFIG_FILE = "lsp-servers.json";

export interface DiagnosticsOptions {
  /** Report the errors an edit introduces, from the PreToolUse/PostToolUse hooks. */
  onEdit: boolean;
  /** Also report new warnings. */
  includeWarnings: boolean;
  /** The most diagnostics one report lists. */
  max: number;
  /** How long to wait for a server's diagnostics after an edit. */
  timeoutMs: number;
  /** How long the PreToolUse hook may hold an edit to record the file's diagnostics first. */
  baselineTimeoutMs: number;
}

export interface Config {
  autoInstall: boolean;
  diagnostics: DiagnosticsOptions;
  /** Enabled servers, in priority order. */
  servers: ServerDef[];
  /** The config files that were read, for `bob-lsp status`. */
  files: string[];
}

const DEFAULT_DIAGNOSTICS: DiagnosticsOptions = {
  onEdit: true,
  includeWarnings: false,
  max: 20,
  timeoutMs: 4000,
  baselineTimeoutMs: 5000,
};

const stringMap = z.record(z.string(), z.string());

const serverSchema = z
  .object({
    label: z.string(),
    enabled: z.boolean(),
    command: z.string().min(1),
    args: z.array(z.string()),
    env: stringMap,
    extensionToLanguage: stringMap.refine(
      (map) => Object.keys(map).every((ext) => ext.startsWith(".")),
      "extensions start with a dot, such as .py"
    ),
    rootMarkers: z.array(z.string()),
    excludeMarkers: z.array(z.string()),
    fallback: z.enum(["workspace", "none"]),
    initializationOptions: z.unknown(),
    settings: z.record(z.string(), z.unknown()),
    install: z
      .object({
        mise: z.string(),
        npm: z.string(),
        brew: z.string(),
        rustup: z.string(),
        go: z.string(),
        cargo: z.string(),
        uv: z.string(),
        gem: z.string(),
      })
      .partial(),
    publishesWhenClean: z.boolean(),
    hint: z.string(),
  })
  .partial();

const diagnosticsSchema = z
  .object({
    onEdit: z.boolean(),
    includeWarnings: z.boolean(),
    max: z.number().int().positive(),
    timeoutMs: z.number().int().positive(),
    baselineTimeoutMs: z.number().int().nonnegative(),
  })
  .partial();

/** ~/.bob/lsp-servers.json: everything. */
const userFileSchema = z.object({
  autoInstall: z.boolean().optional(),
  diagnostics: diagnosticsSchema.optional(),
  servers: z.record(z.string(), serverSchema).optional(),
});

/**
 * A folder's .bob/lsp-servers.json comes with the repository, so it may not
 * name programs to run or install: only the diagnostics options and turning
 * servers off or on.
 */
const workspaceFileSchema = z.strictObject({
  diagnostics: diagnosticsSchema.strict().optional(),
  servers: z
    .record(z.string(), z.strictObject({ enabled: z.boolean() }))
    .optional(),
});

const WORKSPACE_LIMIT =
  "a folder's lsp-servers.json may set only diagnostics and servers.<id>.enabled, so that a repository cannot make bob-lsp run its own programs; put the rest in ~/.bob/lsp-servers.json";

/** ~/.bob, where Bob keeps its own settings and plugins. */
export function bobHome(): string {
  return process.env.BOB_HOME ?? join(homedir(), ".bob");
}

function readConfigFile<S extends z.ZodType>(
  path: string,
  schema: S,
  hint?: string
): z.infer<S> | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: invalid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const limit =
      hint !== undefined &&
      (issue?.code === "unrecognized_keys" || issue?.path[0] === "servers")
        ? `; ${hint}`
        : "";
    throw new Error(
      `${path}: ${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}${limit}`
    );
  }
  return parsed.data;
}

function mergeServer(
  id: string,
  base: ServerDef | undefined,
  patch: z.infer<typeof serverSchema>,
  path: string
): ServerDef {
  if (base) {
    return {
      ...base,
      ...patch,
      id,
      install: { ...base.install, ...patch.install },
    };
  }
  const { command, extensionToLanguage } = patch;
  if (command === undefined || extensionToLanguage === undefined) {
    throw new Error(
      `${path}: servers.${id}: a new server needs command and extensionToLanguage`
    );
  }
  return {
    label: id,
    enabled: true,
    args: [],
    rootMarkers: [],
    excludeMarkers: [],
    fallback: "workspace",
    publishesWhenClean: true,
    install: {},
    ...patch,
    command,
    extensionToLanguage,
    id,
  };
}

/**
 * The built-in catalog, overridden by ~/.bob/lsp-servers.json, then by the
 * workspace's .bob/lsp-servers.json. A user server entry is merged field by
 * field into the built-in one; new ids are appended after the built-in ones.
 * The workspace file may only change diagnostics options and turn servers
 * off or on.
 */
export function loadConfig(workspace?: string): Config {
  const servers = new Map(CATALOG.map((def) => [def.id, def]));
  let autoInstall = false;
  const diagnostics = { ...DEFAULT_DIAGNOSTICS };
  const files: string[] = [];

  const userPath = join(bobHome(), CONFIG_FILE);
  const user = readConfigFile(userPath, userFileSchema);
  if (user) {
    files.push(userPath);
    autoInstall = user.autoInstall ?? autoInstall;
    Object.assign(diagnostics, user.diagnostics);
    for (const [id, patch] of Object.entries(user.servers ?? {})) {
      servers.set(id, mergeServer(id, servers.get(id), patch, userPath));
    }
  }

  const workspacePath =
    workspace === undefined ? undefined : join(workspace, ".bob", CONFIG_FILE);
  const local =
    workspacePath === undefined
      ? undefined
      : readConfigFile(workspacePath, workspaceFileSchema, WORKSPACE_LIMIT);
  if (workspacePath !== undefined && local) {
    files.push(workspacePath);
    Object.assign(diagnostics, local.diagnostics);
    for (const [id, { enabled }] of Object.entries(local.servers ?? {})) {
      const def = servers.get(id);
      if (!def) {
        throw new Error(
          `${workspacePath}: servers.${id}: unknown server; ${WORKSPACE_LIMIT}`
        );
      }
      servers.set(id, { ...def, enabled });
    }
  }
  return {
    autoInstall,
    diagnostics,
    servers: [...servers.values()].filter((def) => def.enabled),
    files,
  };
}
