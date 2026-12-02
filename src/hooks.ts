import { spawn } from "node:child_process";
import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import {
  askBridge,
  baselineResultSchema,
  checkResultSchema,
} from "./control.ts";
import type { CheckResult } from "./control.ts";
import { relevantServers } from "./detect.ts";
import { hookHost } from "./host.ts";
import { installAdvice, installCommand, isInstalled } from "./install.ts";
import {
  displayPath,
  ensureSocketDir,
  realPath,
  resolveFile,
} from "./paths.ts";
import { TOOL_NAME } from "./tool.ts";
import { errorMessage, isNonEmpty, parseJson } from "./util.ts";

/** Bob's tools that change a file, each with the file in `path`. */
export const EDIT_TOOLS = [
  "apply_diff",
  "insert_content",
  "search_and_replace",
  "write_file",
];

export const HOOK_EVENTS = [
  "session-start",
  "pre-tool-use",
  "post-tool-use",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** The part of Bob's hook input bob-lsp reads; other fields pass through. */
const hookInputSchema = z.looseObject({
  cwd: z.string().optional(),
  tool_name: z.string().optional(),
  tool_input: z.looseObject({ path: z.unknown() }).optional(),
});

type HookInput = z.infer<typeof hookInputSchema>;

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  let text = "";
  process.stdin.setEncoding("utf-8");
  for await (const chunk of process.stdin) {
    text += String(chunk);
  }
  return text;
}

/** The file an edit tool call changes, or undefined for any other call. */
function editedFile(input: HookInput, workspace: string): string | undefined {
  const path = input.tool_input?.path;
  const edits =
    input.tool_name !== undefined && EDIT_TOOLS.includes(input.tool_name);
  return edits && typeof path === "string" && path !== ""
    ? resolveFile(workspace, path)
    : undefined;
}

/** Installs `ids` in the background, outside Bob's session, logging to a file. */
function installInBackground(ids: string[]): string | undefined {
  const cli = process.argv[1];
  if (cli === undefined) {
    return undefined;
  }
  const dir = ensureSocketDir();
  const logFile = join(dir, "install.log");
  const lockFile = join(dir, "install.pid");
  if (!takeInstallLock(lockFile)) {
    // Another session's install is still running: two global installs of one package can break it.
    return logFile;
  }
  const out = openSync(logFile, "a");
  const child = spawn(process.execPath, [cli, "install", ...ids], {
    detached: true,
    stdio: ["ignore", out, out],
  });
  writeFileSync(lockFile, String(child.pid ?? ""));
  child.unref();
  return logFile;
}

/** How long a lock without a readable pid counts as held: the moment between taking it and writing the pid. */
const LOCK_GRACE_MS = 10_000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive, but another user's.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/** Takes the install lock, unless a running install holds it. A lock left by a finished install is taken over. */
function takeInstallLock(lockFile: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(lockFile, "wx"));
      return true;
    } catch {
      // Held: by a live install, or left behind.
    }
    let holder = Number.NaN;
    let age = 0;
    try {
      holder = Number(readFileSync(lockFile, "utf-8").trim() || Number.NaN);
      age = Date.now() - statSync(lockFile).mtimeMs;
    } catch {
      continue;
    }
    const held = Number.isInteger(holder)
      ? isAlive(holder)
      : age < LOCK_GRACE_MS;
    if (held) {
      return false;
    }
    rmSync(lockFile, { force: true });
  }
  return false;
}

/** What Bob should know at the start of a session: which languages the tool serves, and what is missing. */
export function sessionStartText(workspace: string, config: Config): string {
  const relevant = relevantServers(config.servers, workspace);
  if (relevant.length === 0) {
    return "";
  }
  const ready = relevant.filter(isInstalled);
  const missing = relevant.filter((def) => !isInstalled(def));
  const lines: string[] = [];
  if (ready.length > 0) {
    const served = ready.map((def) => `${def.label} (${def.id})`).join(", ");
    lines.push(
      `bob-lsp: the \`${TOOL_NAME}\` tool answers definition, references, hover, symbol and diagnostics questions for ${served}. Prefer it to text search for what a name refers to and where it is used. After each edit, bob-lsp reports the errors that edit introduced.`
    );
  }
  if (missing.length === 0) {
    return lines.join("\n");
  }
  const installable = missing.filter(
    (def) => installCommand(def) !== undefined
  );
  const logFile =
    config.autoInstall && installable.length > 0
      ? installInBackground(installable.map((def) => def.id))
      : undefined;
  if (logFile !== undefined) {
    lines.push(
      `bob-lsp: installing ${installable.map((def) => def.id).join(", ")} in the background (log: ${logFile}); the \`${TOOL_NAME}\` tool serves those languages once that finishes.`
    );
  }
  const advise =
    logFile === undefined
      ? missing
      : missing.filter((def) => installCommand(def) === undefined);
  if (advise.length > 0) {
    lines.push(
      "bob-lsp: these language servers are missing, so the `lsp` tool cannot serve their files. Tell the user, with the command for each:",
      ...advise.map(
        (def) => `- ${def.label} (${def.id}): ${installAdvice(def)}`
      )
    );
  }
  return lines.join("\n");
}

function postToolUseText(
  result: CheckResult | undefined,
  file: string
): string {
  if (result === undefined || !result.served || result.count === 0) {
    return "";
  }
  const what = result.baseline
    ? "introduced by this edit"
    : "found after this edit (some may predate it)";
  return [
    `bob-lsp: ${result.count} problem${result.count === 1 ? "" : "s"} ${what} in ${file}:`,
    ...result.lines,
  ].join("\n");
}

/** Runs one hook. It never fails Bob's turn: problems are logged to stderr and the hook prints nothing. */
export async function runHook(event: HookEvent): Promise<void> {
  try {
    const raw = await readStdin();
    if (hookHost() === "ide") {
      // Bob IDE reports the errors an edit introduces itself.
      return;
    }
    const input = hookInputSchema.parse(
      raw.trim() === "" ? {} : parseJson(raw)
    );
    const workspace = realPath(input.cwd ?? process.cwd());
    const config = loadConfig(workspace);

    if (event === "session-start") {
      const text = sessionStartText(workspace, config);
      if (text !== "") {
        process.stdout.write(`${text}\n`);
      }
      return;
    }

    const file = config.diagnostics.onEdit
      ? editedFile(input, workspace)
      : undefined;
    if (file === undefined) {
      return;
    }
    if (event === "pre-tool-use") {
      await askBridge(
        workspace,
        { op: "baseline", file },
        baselineResultSchema,
        config.diagnostics.baselineTimeoutMs + 1000
      );
      return;
    }
    const result = await askBridge(
      workspace,
      { op: "check", file },
      checkResultSchema,
      config.diagnostics.timeoutMs + 1000
    );
    const text = postToolUseText(result, displayPath(workspace, file));
    if (isNonEmpty(text)) {
      process.stdout.write(`${text}\n`);
    }
  } catch (error) {
    process.stderr.write(`bob-lsp hook ${event}: ${errorMessage(error)}\n`);
  }
}
