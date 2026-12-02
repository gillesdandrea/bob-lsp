/**
 * The bridge's control socket. Bob runs the PreToolUse and PostToolUse hooks
 * as separate processes, while the language servers live in the bridge, the
 * MCP server Bob started for the session; the hooks reach it through a unix
 * socket named after the workspace and Bob's process id. One JSON request
 * line, one JSON response line.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import type { Config } from "./config.ts";
import {
  formatDiagnostics,
  newDiagnostics,
  reportable,
} from "./diagnostics.ts";
import type { LspManager } from "./lsp/manager.ts";
import type { Log } from "./lsp/server.ts";
import type { Diagnostic } from "./lsp/types.ts";
import {
  ensureSocketDir,
  socketDir,
  socketPath,
  workspaceKey,
} from "./paths.ts";
import { errorMessage, parseJson } from "./util.ts";

const requestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("baseline"), file: z.string() }),
  z.object({ op: z.literal("check"), file: z.string() }),
  z.object({ op: z.literal("status") }),
]);

export type ControlRequest = z.infer<typeof requestSchema>;

const responseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

export const baselineResultSchema = z.object({ served: z.boolean() });

export const checkResultSchema = z.object({
  /** False when no installed server serves the file. */
  served: z.boolean(),
  /** The new problems, formatted, at most `max` of them plus a "… and N more" line. */
  lines: z.array(z.string()),
  count: z.number(),
  /** False when no diagnostics were recorded before the edit, so every problem counts as new. */
  baseline: z.boolean(),
});

export type CheckResult = z.infer<typeof checkResultSchema>;

export const statusResultSchema = z.object({
  workspace: z.string(),
  pid: z.number(),
  servers: z.array(z.object({ id: z.string(), root: z.string() })),
});

export type StatusResult = z.infer<typeof statusResultSchema>;

/** The promise's value, or undefined once `ms` have passed; the work itself goes on. */
async function withDeadline<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function startControl(
  workspace: string,
  manager: LspManager,
  config: Config,
  log: Log
): Promise<Server> {
  const baselines = new Map<string, Diagnostic[]>();
  /** The baseline request in flight for each file; a newer one or a check replaces it. */
  const pending = new Map<string, symbol>();
  const { timeoutMs, baselineTimeoutMs, includeWarnings, max } =
    config.diagnostics;

  const handle = async (request: ControlRequest): Promise<unknown> => {
    switch (request.op) {
      case "baseline": {
        const token = Symbol(request.file);
        pending.set(request.file, token);
        baselines.delete(request.file);
        const result = await withDeadline(
          manager.diagnostics(request.file, baselineTimeoutMs),
          baselineTimeoutMs
        );
        const current = pending.get(request.file) === token;
        if (current) {
          pending.delete(request.file);
        }
        // A baseline the server never reported on, or that came too late
        // (the edit may have happened since), would make old errors look new.
        if (result?.served === true && result.known && current) {
          baselines.set(request.file, result.items);
        }
        return { served: result?.served ?? false };
      }
      case "check": {
        pending.delete(request.file);
        const before = baselines.get(request.file);
        baselines.delete(request.file);
        const result = await withDeadline(
          manager.diagnostics(request.file, timeoutMs),
          timeoutMs
        );
        if (result === undefined) {
          return {
            served: false,
            lines: [],
            count: 0,
            baseline: before !== undefined,
          } satisfies CheckResult;
        }
        const { items, served } = result;
        const added = reportable(
          before === undefined ? items : newDiagnostics(before, items),
          includeWarnings
        );
        return {
          served,
          lines: formatDiagnostics(workspace, request.file, added, max),
          count: added.length,
          baseline: before !== undefined,
        } satisfies CheckResult;
      }
      case "status": {
        return {
          workspace,
          pid: process.pid,
          servers: manager
            .running()
            .map((server) => ({ id: server.def.id, root: server.root })),
        } satisfies StatusResult;
      }
      default: {
        throw new Error("unknown request");
      }
    }
  };

  const respond = async (socket: Socket, line: string): Promise<void> => {
    try {
      const result = await handle(requestSchema.parse(parseJson(line)));
      socket.end(`${JSON.stringify({ ok: true, result })}\n`);
    } catch (error) {
      const message = errorMessage(error);
      log(`control: ${message}`);
      socket.end(`${JSON.stringify({ ok: false, error: message })}\n`);
    }
  };

  const path = socketPath(workspace, process.ppid);
  ensureSocketDir();
  try {
    unlinkSync(path);
  } catch {
    // No stale socket.
  }
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf-8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end === -1) {
        return;
      }
      const line = buffer.slice(0, end);
      buffer = "";
      void respond(socket, line);
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      chmodSync(path, 0o600);
      resolve();
    });
  });
  server.on("close", () => {
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  });
  return server;
}

/** The process ids above this one, nearest first. */
function ancestors(): number[] {
  const pids: number[] = [];
  let pid = process.ppid;
  for (let depth = 0; depth < 8 && pid > 1; depth += 1) {
    pids.push(pid);
    try {
      pid = Number(
        execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
          encoding: "utf-8",
        }).trim()
      );
    } catch {
      break;
    }
  }
  return pids;
}

/**
 * The sockets of the bridges serving `workspace`. With several (several Bob
 * sessions in one folder), the one belonging to the Bob that runs this hook
 * comes first: the bridge names its socket after its parent, Bob, and Bob is
 * also an ancestor of the hook.
 */
export function findSockets(workspace: string): string[] {
  const prefix = `${workspaceKey(workspace)}-`;
  let names: string[];
  try {
    names = readdirSync(socketDir()).filter(
      (name) => name.startsWith(prefix) && name.endsWith(".sock")
    );
  } catch {
    return [];
  }
  if (names.length <= 1) {
    return names.map((name) => join(socketDir(), name));
  }
  const pidOf = (name: string) =>
    Number(name.slice(prefix.length, -".sock".length));
  const family = ancestors();
  const rank = (name: string) => {
    const index = family.indexOf(pidOf(name));
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return names
    .toSorted((a, b) => rank(a) - rank(b))
    .map((name) => join(socketDir(), name));
}

/** One request line out, the whole answer back. Removes the socket when nothing listens on it any more. */
async function exchange(
  path: string,
  request: ControlRequest,
  timeoutMs: number
): Promise<string> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer from ${path} in ${timeoutMs} ms`));
    }, timeoutMs);
    socket.setEncoding("utf-8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
    });
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(buffer);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ECONNREFUSED") {
        try {
          unlinkSync(path);
        } catch {
          // Already gone.
        }
      }
      reject(error);
    });
  });
}

/** Sends one request to a bridge and checks its answer against `schema`. */
export async function sendControl<S extends z.ZodType>(
  path: string,
  request: ControlRequest,
  schema: S,
  timeoutMs: number
): Promise<z.infer<S>> {
  const response = responseSchema.parse(
    parseJson(await exchange(path, request, timeoutMs))
  );
  if (!response.ok) {
    throw new Error(response.error ?? "request failed");
  }
  return schema.parse(response.result);
}

/** The answer of the first bridge of `workspace` that answers; undefined when none does. */
export async function askBridge<S extends z.ZodType>(
  workspace: string,
  request: ControlRequest,
  schema: S,
  timeoutMs: number
): Promise<z.infer<S> | undefined> {
  for (const path of findSockets(workspace)) {
    try {
      return await sendControl(path, request, schema, timeoutMs);
    } catch {
      // Try the next bridge.
    }
  }
  return undefined;
}
