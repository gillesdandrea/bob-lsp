/** Runs bob-lsp as Bob does, for the integration tests. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { realPath } from "../src/paths.ts";

export const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
export const bobHome = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-home-")));
/** A run directory of the tests' own, away from the sockets of live Bob sessions. */
export const runDir = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-run-")));
export const env: NodeJS.ProcessEnv = {
  ...process.env,
  // As Bob Shell, even when the tests run inside Bob IDE.
  VSCODE_CRASH_REPORTER_PROCESS_TYPE: undefined,
  BOB_LSP_BOB_PROCESS_TYPE: undefined,
  BOB_HOME: bobHome,
  BOB_LSP_RUN_DIR: runDir,
};

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
}

/** A minimal MCP client over the bridge's stdio: newline-delimited JSON-RPC. */
export class Bridge {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    (message: Record<string, unknown>) => void
  >();
  private nextId = 1;
  private buffer = "";

  constructor(workspace: string, extraEnv: NodeJS.ProcessEnv = {}) {
    this.child = spawn(
      process.execPath,
      [CLI, "mcp", "--workspace", workspace],
      {
        cwd: workspace,
        env: { ...env, ...extraEnv },
      }
    );
    this.child.stdout.setEncoding("utf-8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (
        let end = this.buffer.indexOf("\n");
        end !== -1;
        end = this.buffer.indexOf("\n")
      ) {
        const message = JSON.parse(this.buffer.slice(0, end)) as Record<
          string,
          unknown
        >;
        this.buffer = this.buffer.slice(end + 1);
        const id = message.id as number;
        this.pending.get(id)?.(message);
        this.pending.delete(id);
      }
    });
    this.child.stderr.resume();
  }

  private async request(
    method: string,
    params: unknown
  ): Promise<Record<string, unknown>> {
    const id = this.nextId;
    this.nextId += 1;
    return await new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
      );
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
    );
  }

  async tools(): Promise<string[]> {
    const response = await this.request("tools/list", {});
    return (response.result as { tools: { name: string }[] }).tools.map(
      (tool) => tool.name
    );
  }

  async lsp(args: Record<string, unknown>): Promise<ToolResult> {
    const response = await this.request("tools/call", {
      name: "lsp",
      arguments: args,
    });
    return response.result as ToolResult;
  }

  async text(args: Record<string, unknown>): Promise<string> {
    const result = await this.lsp(args);
    const text = result.content.map((part) => part.text).join("\n");
    assert.notEqual(result.isError, true, text);
    return text;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.child.once("exit", () => {
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

/** Runs a hook as Bob does: a separate process, Bob's JSON on stdin. */
export function hook(
  event: string,
  input: Record<string, unknown>,
  extraEnv: NodeJS.ProcessEnv = {}
): string {
  const result = spawnSync(process.execPath, [CLI, "hook", event], {
    input: JSON.stringify(input),
    encoding: "utf-8",
    env: { ...env, ...extraEnv },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

export function project(files: Record<string, string>): string {
  const root = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-project-")));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}
