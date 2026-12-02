/**
 * Drives the bridge as Bob does: the MCP server over stdio, and the hooks as
 * separate processes with Bob's JSON on stdin. Needs pyright-langserver and
 * vtsls on PATH; each language's tests are skipped without its server.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { which } from "../src/paths.ts";
import { Bridge, hook, project } from "./helpers.ts";

describe(
  "Python, with pyright",
  { skip: which("pyright-langserver") === undefined },
  () => {
    const workspace = project({
      "pyproject.toml": "[project]\nname = 'demo'\n",
      "pkg/__init__.py": "",
      "pkg/util.py":
        'def greet(name: str) -> str:\n    return "hi " + name\n\n\nclass Greeter:\n    def hello(self) -> str:\n        return greet("class")\n',
      "pkg/other.py":
        "class Other:\n    def hello(self) -> None:\n        pass\n",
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
      assert.match(text, /^main\.py$/mu);
      assert.match(text, /^ {4}4:\d+: print\(greet\("bob"\)\)$/mu);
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

    it("lists only the top-level symbols with depth 0", async () => {
      const text = await bridge.text({
        operation: "documentSymbol",
        filePath: "pkg/util.py",
        depth: 0,
      });
      assert.match(text, /^Function greet/mu);
      assert.match(text, /^Class Greeter \(5-7\)$/mu);
      assert.doesNotMatch(text, /hello/u);
    });

    it("finds a symbol by name path, with its body", async () => {
      const text = await bridge.text({
        operation: "findSymbol",
        filePath: "pkg/util.py",
        namePath: "Greeter/hello",
        includeBody: true,
      });
      assert.match(text, /^Method Greeter\/hello \(pkg\/util\.py:6-7\)/u);
      assert.match(text, /return greet\("class"\)/u);
    });

    it("finds a symbol in the whole project", async () => {
      const text = await bridge.text({
        operation: "findSymbol",
        filePath: "main.py",
        namePath: "hello",
        workspace: true,
      });
      assert.match(text, /Greeter\/hello \(pkg\/util\.py:6-7\)/u);
      assert.match(text, /Other\/hello \(pkg\/other\.py:2-3\)/u);
    });

    it("anchors a name path and matches part of a name", async () => {
      const anchored = await bridge.text({
        operation: "findSymbol",
        filePath: "pkg/util.py",
        namePath: "/hello",
      });
      assert.match(anchored, /^No symbol matches/u);
      const partial = await bridge.text({
        operation: "findSymbol",
        filePath: "pkg/util.py",
        namePath: "Greet",
        substringMatching: true,
        depth: 1,
      });
      assert.match(partial, /^Class Greeter .*\n {2}Method hello/mu);
    });

    it("groups references by the symbol that contains them", async () => {
      const text = await bridge.text({
        operation: "findReferences",
        filePath: "pkg/util.py",
        symbol: "greet",
      });
      assert.match(
        text,
        /^main\.py\n {2}\(top level\)\n {4}1:\d+: from pkg\.util import greet/mu
      );
      assert.match(
        text,
        /^ {2}Method Greeter\/hello \(6-7\)\n {4}7:\d+: return greet\("class"\)/mu
      );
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
