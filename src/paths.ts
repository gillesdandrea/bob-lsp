import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import type { ServerDef } from "./catalog.ts";

/** The absolute path of `command` on PATH, or undefined. */
export function which(
  command: string,
  path = process.env.PATH ?? ""
): string | undefined {
  if (command.includes("/")) {
    return isExecutable(command) ? resolve(command) : undefined;
  }
  for (const dir of path.split(delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = join(dir, command);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The real path, so that it matches the URIs language servers send back; the path itself if it does not exist. */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** `file` resolved against the workspace, as a real path. */
export function resolveFile(workspace: string, file: string): string {
  return realPath(isAbsolute(file) ? file : resolve(workspace, file));
}

/** The path to show: relative to the workspace when inside it. */
export function displayPath(workspace: string, path: string): string {
  const rel = relative(workspace, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

export function isInside(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

export function extensionOf(path: string): string {
  return extname(path).toLowerCase();
}

export function serversFor(servers: ServerDef[], path: string): ServerDef[] {
  const ext = extensionOf(path);
  return ext ? servers.filter((def) => ext in def.extensionToLanguage) : [];
}

/**
 * The project root a server should run in for `file`: the nearest directory,
 * from the file's own upwards, that holds one of the server's root markers.
 * The search stops at the workspace root for files inside it. A directory
 * that also holds an exclude marker rules the server out. With no marker,
 * the fallback decides: the workspace root, or no server.
 */
export function findRoot(
  def: ServerDef,
  workspace: string,
  file: string
): string | undefined {
  const inside = isInside(workspace, file);
  const holds = (dir: string, markers: string[]) =>
    markers.some((marker) => existsSync(join(dir, marker)));
  let dir = dirname(file);
  for (;;) {
    if (holds(dir, def.excludeMarkers)) {
      return undefined;
    }
    if (holds(dir, def.rootMarkers)) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir || (inside && dir === workspace)) {
      break;
    }
    dir = parent;
  }
  if (def.fallback === "none") {
    return undefined;
  }
  return inside ? workspace : dirname(file);
}

/**
 * Where the bridges of all workspaces put their sockets. Not under TMPDIR:
 * Bob starts MCP servers with only HOME, LOGNAME, PATH, SHELL, TERM and USER,
 * while hooks get its whole environment, so the two would disagree. Short,
 * since a unix socket path is limited to ~104 bytes. BOB_LSP_RUN_DIR moves
 * it, for tests.
 */
export function socketDir(): string {
  return (
    process.env.BOB_LSP_RUN_DIR ??
    join("/tmp", `bob-lsp-${process.getuid?.() ?? "user"}`)
  );
}

/** Creates the socket directory, and refuses one that another user owns or can read. */
export function ensureSocketDir(): string {
  const dir = socketDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = statSync(dir);
  // Group and other permission bits.
  // oxlint-disable-next-line no-bitwise
  const shared = (stat.mode & 0o077) !== 0;
  if (stat.uid !== process.getuid?.() || shared) {
    throw new Error(`${dir} is not private to this user; remove it`);
  }
  return dir;
}

export function workspaceKey(workspace: string): string {
  return createHash("sha256").update(workspace).digest("hex").slice(0, 12);
}

/** The socket of the bridge serving `workspace` for the Bob process `bobPid`. */
export function socketPath(workspace: string, bobPid: number): string {
  return join(socketDir(), `${workspaceKey(workspace)}-${bobPid}.sock`);
}
