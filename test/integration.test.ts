/**
 * Drives the bridge as Bob does: the MCP server over stdio, and the hooks as
 * separate processes with Bob's JSON on stdin. Needs pyright-langserver and
 * vtsls on PATH; each language's tests are skipped without its server.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { realPath, which } from "../src/paths.ts";

const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
const bobHome = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-home-")));
const env = { ...process.env, BOB_HOME: bobHome };

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
}

/** A minimal MCP client over the bridge's stdio: newline-delimited JSON-RPC. */
class Bridge {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    (message: Record<string, unknown>) => void
  >();
  private nextId = 1;
  private buffer = "";

  constructor(workspace: string) {
    this.child = spawn(
      process.execPath,
      [CLI, "mcp", "--workspace", workspace],
      {
        cwd: workspace,
        env,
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
function hook(event: string, input: Record<string, unknown>): string {
  const result = spawnSync(process.execPath, [CLI, "hook", event], {
    input: JSON.stringify(input),
    encoding: "utf-8",
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function project(files: Record<string, string>): string {
  const root = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-project-")));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

describe(
  "Python, with pyright",
  { skip: which("pyright-langserver") === undefined },
  () => {
    const workspace = project({
      "pyproject.toml": "[project]\nname = 'demo'\n",
      "pkg/__init__.py": "",
      "pkg/util.py": 'def greet(name: str) -> str:\n    return "hi " + name\n',
      "main.py":
        'from pkg.util import greet\n\nold: int = "already broken"\nprint(greet("bob"))\n',
    });
    const bridge = new Bridge(workspace);

    before(async () => {
      await bridge.initialize();
    });
    after(async () => {
      await bridge.close();
    });

    it("lists the lsp tool", async () => {
      assert.deepEqual(await bridge.tools(), ["lsp"]);
    });

    it("goes to a definition across files", async () => {
      const text = await bridge.text({
        operation: "goToDefinition",
        filePath: "main.py",
        line: 4,
        symbol: "greet",
      });
      assert.match(text, /^pkg\/util\.py:1:5: def greet/mu);
    });

    it("finds references", async () => {
      const text = await bridge.text({
        operation: "findReferences",
        filePath: "pkg/util.py",
        symbol: "greet",
      });
      assert.match(text, /main\.py:1:/u);
      assert.match(text, /main\.py:4:/u);
    });

    it("hovers", async () => {
      const text = await bridge.text({
        operation: "hover",
        filePath: "main.py",
        line: 4,
        symbol: "greet",
      });
      assert.match(text, /\(name: str\) -> str/u);
    });

    it("outlines a file", async () => {
      const text = await bridge.text({
        operation: "documentSymbol",
        filePath: "pkg/util.py",
      });
      assert.match(text, /Function greet/u);
    });

    it("reports diagnostics", async () => {
      const text = await bridge.text({
        operation: "diagnostics",
        filePath: "main.py",
      });
      assert.match(text, /main\.py:3:\d+ error/u);
    });

    it("reports only the errors an edit introduces", async () => {
      const input = {
        cwd: workspace,
        tool_name: "write_file",
        tool_input: { path: "main.py" },
      };
      assert.equal(hook("pre-tool-use", input), "");
      writeFileSync(
        join(workspace, "main.py"),
        'from pkg.util import greet\n\nold: int = "already broken"\nprint(greet(42))\n'
      );
      const report = hook("post-tool-use", input);
      assert.match(
        report,
        /^bob-lsp: 1 problem introduced by this edit in main\.py:/u
      );
      assert.match(report, /main\.py:4:\d+ error/u);
      assert.doesNotMatch(report, /main\.py:3:/u);
    });

    it("says nothing after a clean edit", () => {
      const input = {
        cwd: workspace,
        tool_name: "apply_diff",
        tool_input: { path: "pkg/util.py" },
      };
      hook("pre-tool-use", input);
      writeFileSync(
        join(workspace, "pkg/util.py"),
        'def greet(name: str) -> str:\n    return "hello " + name\n'
      );
      assert.equal(hook("post-tool-use", input), "");
    });

    it("ignores tools that do not edit", () => {
      assert.equal(
        hook("post-tool-use", {
          cwd: workspace,
          tool_name: "read_file",
          tool_input: { path: "main.py" },
        }),
        ""
      );
    });

    it("tells Bob about the tool at session start", () => {
      assert.match(
        hook("session-start", { cwd: workspace }),
        /the `lsp` tool .* Python \(pyright\)/u
      );
    });
  }
);

describe(
  "TypeScript, with vtsls",
  { skip: which("vtsls") === undefined },
  () => {
    const workspace = project({
      "package.json": '{ "name": "demo", "type": "module" }\n',
      "tsconfig.json":
        '{ "compilerOptions": { "strict": true, "module": "nodenext" } }\n',
      "src/util.ts":
        'export function greet(name: string): string {\n  return "hi " + name;\n}\n',
      "src/main.ts":
        'import { greet } from "./util.js";\n\nconsole.log(greet("bob"));\n',
    });
    const bridge = new Bridge(workspace);

    before(async () => {
      await bridge.initialize();
    });
    after(async () => {
      await bridge.close();
    });

    it("goes to a definition across files", async () => {
      const text = await bridge.text({
        operation: "goToDefinition",
        filePath: "src/main.ts",
        line: 3,
        symbol: "greet",
      });
      assert.match(text, /^src\/util\.ts:1:17: export function greet/mu);
    });

    it("finds callers", async () => {
      const text = await bridge.text({
        operation: "incomingCalls",
        filePath: "src/util.ts",
        symbol: "greet",
      });
      assert.match(text, /called by:/u);
      assert.match(text, /src\/main\.ts/u);
    });

    it("reports only the errors an edit introduces", () => {
      const input = {
        cwd: workspace,
        tool_name: "search_and_replace",
        tool_input: { path: "src/main.ts" },
      };
      hook("pre-tool-use", input);
      writeFileSync(
        join(workspace, "src/main.ts"),
        'import { greet } from "./util.js";\n\nconsole.log(greet(42));\n'
      );
      const report = hook("post-tool-use", input);
      assert.match(report, /src\/main\.ts:3:\d+ error \[ts 2345\]/u);
    });
  }
);
