import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";

import { bobHome } from "./config.ts";
import { EDIT_TOOLS } from "./hooks.ts";
import { BRIDGE_MARKER, IDE_MARKER } from "./host.ts";
import { realPath, which } from "./paths.ts";
import { TOOL_NAME } from "./tool.ts";
import { isRecord, parseJson } from "./util.ts";
import { VERSION } from "./version.ts";

export const PLUGIN_NAME = "bob-lsp";

/** Bob expands this reference in MCP arguments to the session's workspace folder. */
const WORKSPACE_FOLDER = ["$", "{workspaceFolder}"].join("");

/** A reference Bob expands, in MCP arguments and env, to a variable of its own environment. */
const bobEnv = (name: string) => ["$", `{env:${name}}`].join("");

/** Where Bob looks for the plugin: ~/.bob/plugins/bob-lsp, or <workspace>/.bob/plugins/bob-lsp. */
export function pluginDir(workspace?: string): string {
  return workspace === undefined
    ? join(bobHome(), "plugins", PLUGIN_NAME)
    : join(workspace, ".bob", "plugins", PLUGIN_NAME);
}

/** This package's CLI entry point: dist/cli.js once built, src/cli.ts from a checkout. */
function cliPath(): string {
  const here = import.meta.filename;
  return realPath(join(import.meta.dirname, `cli${extname(here)}`));
}

/** node by its PATH entry, which survives node upgrades better than this process's versioned execPath. */
function nodePath(): string {
  return which("node") ?? process.execPath;
}

const shellQuote = (value: string) =>
  `'${value.replaceAll("'", String.raw`'\''`)}'`;

function isOurs(dir: string): boolean {
  try {
    const manifest = parseJson(readFileSync(join(dir, "plugin.json"), "utf-8"));
    return isRecord(manifest) && manifest.name === PLUGIN_NAME;
  } catch {
    return false;
  }
}

/** The plugin's files, pointing at this installation of bob-lsp. */
export function pluginFiles(): Record<string, unknown> {
  const node = nodePath();
  const cli = cliPath();
  const hook = (event: string, timeout: number) => ({
    type: "command",
    command: `${shellQuote(node)} ${shellQuote(cli)} hook ${event}`,
    timeout,
  });
  const editMatcher = `^(${EDIT_TOOLS.join("|")})$`;
  return {
    "plugin.json": {
      name: PLUGIN_NAME,
      displayName: "bob-lsp",
      description:
        "Language servers for IBM Bob Shell: definitions, references, types, symbols, and the errors each edit introduces.",
      version: VERSION,
      author: { name: "Gilles d'Andrea" },
      homepage: "https://github.com/gillesdandrea/bob-lsp",
    },
    "mcp.json": {
      mcpServers: {
        lsp: {
          command: node,
          args: [cli, "mcp", "--workspace", WORKSPACE_FOLDER],
          // Bob passes MCP servers only a few variables: hand over the one
          // that tells Bob IDE from Bob Shell.
          env: { [BRIDGE_MARKER]: bobEnv(IDE_MARKER) },
          alwaysAllow: [TOOL_NAME],
        },
      },
    },
    "hooks/hooks.json": {
      hooks: {
        SessionStart: [
          { matcher: "^startup$", hooks: [hook("session-start", 15)] },
        ],
        PreToolUse: [
          { matcher: editMatcher, hooks: [hook("pre-tool-use", 15)] },
        ],
        PostToolUse: [
          { matcher: editMatcher, hooks: [hook("post-tool-use", 15)] },
        ],
      },
    },
  };
}

/** Writes the plugin into Bob's plugin folder. Refuses to overwrite a folder that holds another plugin. */
export function enable(workspace?: string): string {
  const dir = pluginDir(workspace);
  if (existsSync(dir) && !isOurs(dir)) {
    throw new Error(
      `${dir} exists and is not the bob-lsp plugin; remove it first`
    );
  }
  rmSync(dir, { recursive: true, force: true });
  for (const [name, content] of Object.entries(pluginFiles())) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  }
  return dir;
}

/** Removes the plugin; false when it was not there. */
export function disable(workspace?: string): boolean {
  const dir = pluginDir(workspace);
  if (!existsSync(dir)) {
    return false;
  }
  if (!isOurs(dir)) {
    throw new Error(`${dir} is not the bob-lsp plugin; leaving it`);
  }
  rmSync(dir, { recursive: true, force: true });
  return true;
}

export function isEnabled(workspace?: string): boolean {
  return isOurs(pluginDir(workspace));
}
