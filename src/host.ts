/**
 * Which Bob runs bob-lsp: Bob Shell (the CLI) or Bob IDE. Both load plugins
 * from ~/.bob/plugins, but Bob IDE already gets code intelligence and
 * post-edit errors from its editor, so bob-lsp stays out of its way.
 */
import { execFileSync } from "node:child_process";

export type Host = "cli" | "ide";

/**
 * VS Code sets this in its extension host, where Bob IDE runs, and removes
 * it from the shells of its integrated terminal, so a Bob Shell started
 * there does not look like the IDE.
 */
export const IDE_MARKER = "VSCODE_CRASH_REPORTER_PROCESS_TYPE";

/**
 * Bob starts MCP servers with only a few variables. The plugin's mcp.json
 * passes the marker through under this name, with Bob's ${env:…} expansion.
 */
export const BRIDGE_MARKER = "BOB_LSP_BOB_PROCESS_TYPE";

const EXTENSION_HOST = "extensionHost";

/** The host as the environment tells it: hooks get Bob's whole environment. */
export function hostFromEnv(env: NodeJS.ProcessEnv): Host | undefined {
  return env[IDE_MARKER] === EXTENSION_HOST ||
    env[BRIDGE_MARKER] === EXTENSION_HOST
    ? "ide"
    : undefined;
}

/** True when `pid` is a child process of an Electron app, as VS Code's extension host is. */
export function isElectronChild(pid: number): boolean {
  try {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf-8",
    });
    return / --type=\w/u.test(command);
  } catch {
    return false;
  }
}

/**
 * The host of the bridge, whose parent is Bob: the marker Bob passed, or
 * else its parent's command line.
 */
export function bridgeHost(env: NodeJS.ProcessEnv = process.env): Host {
  return hostFromEnv(env) ?? (isElectronChild(process.ppid) ? "ide" : "cli");
}

/** The host of a hook: Bob runs hooks with its own environment. */
export function hookHost(env: NodeJS.ProcessEnv = process.env): Host {
  return hostFromEnv(env) ?? "cli";
}
