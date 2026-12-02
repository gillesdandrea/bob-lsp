import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import type { ServerDef } from "./catalog.ts";
import { extensionOf } from "./paths.ts";

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "venv",
  "__pycache__",
  "Pods",
  "DerivedData",
]);
const MAX_FILES = 20_000;
const MAX_DEPTH = 6;

function gitFiles(root: string): string[] | undefined {
  try {
    const output = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: root,
        encoding: "utf-8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    return output.split("\0").filter(Boolean).slice(0, MAX_FILES);
  } catch {
    return undefined;
  }
}

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const queue: [string, number][] = [[root, 0]];
  for (
    let next = queue.shift();
    next !== undefined && files.length < MAX_FILES;
    next = queue.shift()
  ) {
    const [dir, depth] = next;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        files.push(entry.name);
      } else if (
        entry.isDirectory() &&
        depth < MAX_DEPTH &&
        !entry.name.startsWith(".") &&
        !SKIP_DIRS.has(entry.name)
      ) {
        queue.push([join(dir, entry.name), depth + 1]);
      }
    }
  }
  return files;
}

/** The file extensions in the workspace: its git files, or a bounded walk outside git. */
export function workspaceExtensions(root: string): Set<string> {
  const files = gitFiles(root) ?? walkFiles(root);
  const extensions = new Set<string>();
  for (const file of files) {
    const ext = extensionOf(file);
    if (ext) {
      extensions.add(ext);
    }
  }
  return extensions;
}

/** The servers that serve files present in the workspace, in config order. */
export function relevantServers(
  servers: ServerDef[],
  root: string
): ServerDef[] {
  const extensions = workspaceExtensions(root);
  return servers.filter((def) =>
    Object.keys(def.extensionToLanguage).some((ext) => extensions.has(ext))
  );
}
