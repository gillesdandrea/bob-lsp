import type { Server } from "node:net";

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

import { loadConfig } from "./config.ts";
import { startControl } from "./control.ts";
import { relevantServers } from "./detect.ts";
import { bridgeHost } from "./host.ts";
import { installAdvice } from "./install.ts";
import { LspManager } from "./lsp/manager.ts";
import { NotInstalledError } from "./lsp/server.ts";
import { realPath } from "./paths.ts";
import { runTool, TOOL_DESCRIPTION, TOOL_NAME, toolInput } from "./tool.ts";
import { errorMessage } from "./util.ts";
import { VERSION } from "./version.ts";

const log = (message: string): void => {
  process.stderr.write(`bob-lsp: ${message}\n`);
};

function errorText(error: unknown): string {
  if (error instanceof NotInstalledError) {
    return `${error.message}. Ask the user to install it: ${installAdvice(error.def)}.`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The workspace the bridge serves: the --workspace Bob passes (it expands
 * `${workspaceFolder}` in MCP arguments), else the directory Bob started it in.
 */
function workspaceFrom(argument: string | undefined): string {
  const usable =
    argument !== undefined && argument !== "" && !argument.includes("${");
  return realPath(usable ? argument : process.cwd());
}

/** Runs the MCP server Bob talks to over stdio, until Bob closes it. */
export async function runMcp(workspaceArgument?: string): Promise<void> {
  const workspace = workspaceFrom(workspaceArgument);
  const config = loadConfig(workspace);
  const manager = new LspManager(workspace, config, log);

  const server = new McpServer({ name: "bob-lsp", version: VERSION });
  const tool = server.registerTool(
    TOOL_NAME,
    {
      title: "Language server",
      description: TOOL_DESCRIPTION,
      inputSchema: z.object(toolInput),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const text = await runTool(manager, args);
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: errorText(error) }],
        };
      }
    }
  );

  if (bridgeHost() === "ide") {
    // Bob IDE gets code intelligence and post-edit errors from its editor:
    // offer no tool and start no language server, but answer Bob, which
    // would otherwise retry the server.
    tool.disable();
    const exit = () => process.exit(0);
    process.stdin.on("end", exit);
    process.stdin.on("close", exit);
    await server.connect(new StdioServerTransport());
    log("idle in Bob IDE, which has its own language support");
    return;
  }

  // Without the socket the edit hooks cannot reach the bridge, but the tool still works.
  let control: Server | undefined;
  try {
    control = await startControl(workspace, manager, config, log);
  } catch (error) {
    log(`edit diagnostics are off: ${errorMessage(error)}`);
  }

  let closing = false;
  const close = () => {
    if (closing) {
      return;
    }
    closing = true;
    control?.close();
    void manager.shutdown().finally(() => process.exit(0));
  };
  process.stdin.on("end", close);
  process.stdin.on("close", close);
  process.on("SIGTERM", close);
  process.on("SIGINT", close);

  await server.connect(new StdioServerTransport());
  log(`serving ${workspace}`);

  // Warm the servers of the workspace's languages, so the first edit's diagnostics do not wait for a cold start.
  setImmediate(() => {
    const ids = relevantServers(config.servers, workspace).map((def) => def.id);
    manager.prewarm(ids).catch((error: unknown) => {
      log(`prewarm: ${errorMessage(error)}`);
    });
  });
}
