#!/usr/bin/env node
import { defineCommand, runMain } from "citty";

import { loadConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { askBridge, statusResultSchema } from "./control.ts";
import { relevantServers } from "./detect.ts";
import { disable, enable, isEnabled, pluginDir } from "./enable.ts";
import { HOOK_EVENTS, runHook } from "./hooks.ts";
import { installAdvice, installServers, isInstalled } from "./install.ts";
import type { InstallOutcome } from "./install.ts";
import { realPath, which } from "./paths.ts";
import { isNonEmpty } from "./util.ts";
import { VERSION } from "./version.ts";

/** How `bob-lsp install` reports each outcome. */
const INSTALL_STATUS: Record<InstallOutcome["status"], string> = {
  present: "already installed",
  installed: "installed",
  failed: "failed",
  manual: "install it yourself",
  planned: "would run",
};

const workspaceFlag = {
  workspace: {
    type: "boolean",
    description:
      "The plugin of the current folder (.bob/plugins) instead of the global one (~/.bob/plugins)",
  },
} as const;

/** The servers named on the command line, or those of the current folder's languages. */
function selectServers(
  config: Config,
  ids: string[],
  all: boolean,
  cwd: string
) {
  if (ids.length > 0) {
    const unknown = ids.filter(
      (id) => !config.servers.some((def) => def.id === id)
    );
    if (unknown.length > 0) {
      throw new Error(
        `unknown server ${unknown.join(", ")}; known: ${config.servers.map((def) => def.id).join(", ")}`
      );
    }
    return config.servers.filter((def) => ids.includes(def.id));
  }
  return all ? config.servers : relevantServers(config.servers, cwd);
}

const mcp = defineCommand({
  meta: {
    name: "mcp",
    description: "Run the MCP server Bob starts (from the plugin's mcp.json)",
  },
  args: { workspace: { type: "string", description: "The workspace folder" } },
  run: async ({ args }) => {
    const { runMcp } = await import("./mcp.ts");
    await runMcp(args.workspace);
  },
});

const hook = defineCommand({
  meta: {
    name: "hook",
    description: `Run a Bob hook: ${HOOK_EVENTS.join(", ")}`,
  },
  args: {
    event: {
      type: "positional",
      required: true,
      description: HOOK_EVENTS.join(" | "),
    },
  },
  run: async ({ args }) => {
    const event = HOOK_EVENTS.find((name) => name === args.event);
    if (event === undefined) {
      throw new Error(
        `unknown hook ${args.event}; expected ${HOOK_EVENTS.join(", ")}`
      );
    }
    await runHook(event);
  },
});

const install = defineCommand({
  meta: {
    name: "install",
    description:
      "Install language servers: those named, or the missing ones for the current folder's languages",
  },
  args: {
    all: { type: "boolean", description: "Every server in the catalog" },
    "dry-run": {
      type: "boolean",
      description: "Print the commands without running them",
    },
  },
  run: ({ args }) => {
    const cwd = realPath(process.cwd());
    const defs = selectServers(loadConfig(cwd), args._, Boolean(args.all), cwd);
    if (defs.length === 0) {
      console.log(
        "No language server applies to this folder; name one, or pass --all."
      );
      return;
    }
    let failed = false;
    for (const outcome of installServers(defs, {
      dryRun: Boolean(args["dry-run"]),
    })) {
      const { def, status, detail } = outcome;
      failed ||= status === "failed" || status === "manual";
      console.log(
        `${def.id}: ${INSTALL_STATUS[status]}${isNonEmpty(detail) ? `: ${detail}` : ""}`
      );
    }
    if (failed) {
      process.exitCode = 1;
    }
  },
});

const status = defineCommand({
  meta: {
    name: "status",
    description:
      "Show the language servers for the current folder, and what to install",
  },
  args: {
    all: { type: "boolean", description: "Every server in the catalog" },
  },
  run: async ({ args }) => {
    const cwd = realPath(process.cwd());
    const config = loadConfig(cwd);
    const plugin = isEnabled(cwd)
      ? pluginDir(cwd)
      : isEnabled()
        ? pluginDir()
        : undefined;
    console.log(`plugin: ${plugin ?? "not enabled (run bob-lsp enable)"}`);
    console.log(
      `config: ${config.files.join(", ") || "built-in catalog only"}`
    );
    const bridge = await askBridge(
      cwd,
      { op: "status" },
      statusResultSchema,
      2000
    );
    console.log(
      bridge
        ? `bridge: pid ${bridge.pid}, running ${bridge.servers.map((s) => `${s.id} (${s.root})`).join(", ") || "no servers yet"}`
        : "bridge: not running for this folder (Bob starts it)"
    );
    const defs = selectServers(config, [], Boolean(args.all), cwd);
    if (defs.length === 0) {
      console.log(
        "servers: none apply to this folder's files (--all lists the catalog)"
      );
      return;
    }
    console.log("servers:");
    for (const def of defs) {
      const extensions = Object.keys(def.extensionToLanguage).join(" ");
      console.log(
        isInstalled(def)
          ? `  ✓ ${def.id}: ${def.label} (${extensions}): ${which(def.command)}`
          : `  ✗ ${def.id}: ${def.label} (${extensions}): missing; ${installAdvice(def)}`
      );
    }
  },
});

const enableCommand = defineCommand({
  meta: { name: "enable", description: "Add the bob-lsp plugin to Bob" },
  args: workspaceFlag,
  run: ({ args }) => {
    const dir = enable(
      args.workspace === true ? realPath(process.cwd()) : undefined
    );
    console.log(`bob-lsp plugin written to ${dir}; restart Bob to load it.`);
  },
});

const disableCommand = defineCommand({
  meta: { name: "disable", description: "Remove the bob-lsp plugin from Bob" },
  args: workspaceFlag,
  run: ({ args }) => {
    const workspace =
      args.workspace === true ? realPath(process.cwd()) : undefined;
    console.log(
      disable(workspace)
        ? `Removed ${pluginDir(workspace)}.`
        : "The plugin was not enabled."
    );
  },
});

const main = defineCommand({
  meta: {
    name: "bob-lsp",
    version: VERSION,
    description:
      "Language servers for IBM Bob Shell: definitions, references, types, symbols, and the errors each edit introduces",
  },
  subCommands: {
    enable: enableCommand,
    disable: disableCommand,
    status,
    install,
    mcp,
    hook,
  },
});

await runMain(main);
