import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { CATALOG } from "../src/catalog.ts";
import { loadConfig } from "../src/config.ts";
import {
  formatDiagnostic,
  newDiagnostics,
  reportable,
} from "../src/diagnostics.ts";
import type { Diagnostic } from "../src/lsp/types.ts";
import { findRoot, realPath } from "../src/paths.ts";
import {
  enclosingSymbol,
  matchesNamePath,
  namePathOf,
  parseNamePath,
  plainName,
  toNodes,
} from "../src/symbols.ts";
import type { SymbolNode } from "../src/symbols.ts";
import { resolvePosition } from "../src/tool.ts";
import type { ToolInput } from "../src/tool.ts";
import { VERSION } from "../src/version.ts";

const at = (line: number, message: string, severity = 1): Diagnostic => ({
  range: {
    start: { line, character: 0 },
    end: { line, character: 1 },
  },
  severity,
  source: "test",
  message,
});

const scratch = () => realPath(mkdtempSync(join(tmpdir(), "bob-lsp-test-")));

// Read no ~/.bob/lsp-servers.json the machine may have.
process.env.BOB_HOME = scratch();

const catalogEntry = (id: string) => {
  const def = CATALOG.find((entry) => entry.id === id);
  assert.ok(def, id);
  return def;
};

describe("newDiagnostics", () => {
  it("ignores errors that only moved", () => {
    const before = [at(3, "a"), at(7, "b")];
    const after = [at(5, "a"), at(9, "b"), at(10, "c")];
    assert.deepEqual(
      newDiagnostics(before, after).map((d) => d.message),
      ["c"]
    );
  });

  it("counts repeated errors", () => {
    const before = [at(1, "x")];
    const after = [at(1, "x"), at(4, "x")];
    assert.equal(newDiagnostics(before, after).length, 1);
  });
});

describe("reportable", () => {
  it("keeps errors only, unless warnings are asked for, in file order", () => {
    const list = [at(9, "late"), at(2, "warn", 2), at(1, "early")];
    assert.deepEqual(
      reportable(list, false).map((d) => d.message),
      ["early", "late"]
    );
    assert.deepEqual(
      reportable(list, true).map((d) => d.message),
      ["early", "warn", "late"]
    );
  });

  it("formats 1-based positions relative to the workspace", () => {
    assert.equal(
      formatDiagnostic("/w", "/w/src/a.ts", { ...at(11, "boom"), code: 2304 }),
      "src/a.ts:12:1 error [test 2304]: boom"
    );
  });
});

describe("resolvePosition", () => {
  const text = "import x\nconst total = sum(a, b)\nreturn total\n";
  const input = (extra: Partial<ToolInput>): ToolInput => ({
    operation: "hover",
    filePath: "f.ts",
    ...extra,
  });

  it("uses line and character, 1-based", () => {
    assert.deepEqual(resolvePosition(text, input({ line: 2, character: 7 })), {
      line: 1,
      character: 6,
    });
  });

  it("finds the symbol on the line, as a whole word", () => {
    assert.deepEqual(resolvePosition(text, input({ line: 2, symbol: "sum" })), {
      line: 1,
      character: 14,
    });
  });

  it("finds the first occurrence of the symbol without a line", () => {
    assert.deepEqual(resolvePosition(text, input({ symbol: "total" })), {
      line: 1,
      character: 6,
    });
  });

  it("prefers a whole word on a later line to part of a longer name", () => {
    const source = 'import { fooBar } from "./x";\nfunction foo() {}\n';
    assert.deepEqual(resolvePosition(source, input({ symbol: "foo" })), {
      line: 1,
      character: 9,
    });
  });

  it("rejects a line past the end", () => {
    assert.throws(
      () => resolvePosition(text, input({ line: 40 })),
      /past the end/u
    );
  });
});

describe("findRoot", () => {
  it("picks the nearest marker below the workspace", () => {
    const workspace = scratch();
    mkdirSync(join(workspace, "pkg", "src"), { recursive: true });
    writeFileSync(join(workspace, "package.json"), "{}");
    writeFileSync(join(workspace, "pkg", "tsconfig.json"), "{}");
    const file = join(workspace, "pkg", "src", "a.ts");
    assert.equal(
      findRoot(catalogEntry("vtsls"), workspace, file),
      join(workspace, "pkg")
    );
  });

  it("rules a server out with an exclude marker", () => {
    const workspace = scratch();
    writeFileSync(join(workspace, "deno.json"), "{}");
    assert.equal(
      findRoot(catalogEntry("vtsls"), workspace, join(workspace, "a.ts")),
      undefined
    );
  });

  it("falls back to the workspace, or to nothing", () => {
    const workspace = scratch();
    assert.equal(
      findRoot(catalogEntry("pyright"), workspace, join(workspace, "a.py")),
      workspace
    );
    assert.equal(
      findRoot(catalogEntry("jdtls"), workspace, join(workspace, "A.java")),
      undefined
    );
  });
});

describe("loadConfig", () => {
  /** Writes ~/.bob/lsp-servers.json and a workspace's .bob/lsp-servers.json; returns the workspace. */
  const configure = (user: unknown, local?: unknown): string => {
    writeFileSync(
      join(process.env.BOB_HOME ?? "", "lsp-servers.json"),
      JSON.stringify(user)
    );
    const workspace = scratch();
    if (local !== undefined) {
      mkdirSync(join(workspace, ".bob"));
      writeFileSync(
        join(workspace, ".bob", "lsp-servers.json"),
        JSON.stringify(local)
      );
    }
    return workspace;
  };

  afterEach(() => {
    rmSync(join(process.env.BOB_HOME ?? "", "lsp-servers.json"), {
      force: true,
    });
  });

  it("merges the user file over the catalog, then the workspace file", () => {
    const workspace = configure(
      {
        diagnostics: { includeWarnings: true },
        servers: {
          ruff: {
            command: "ruff",
            args: ["server"],
            extensionToLanguage: { ".py": "python" },
          },
          gopls: { args: ["-remote=auto"] },
        },
      },
      { diagnostics: { max: 5 }, servers: { pyright: { enabled: false } } }
    );
    const config = loadConfig(workspace);
    const ids = config.servers.map((def) => def.id);
    assert.ok(!ids.includes("pyright"));
    assert.equal(ids.at(-1), "ruff");
    assert.deepEqual(config.servers.find((def) => def.id === "gopls")?.args, [
      "-remote=auto",
    ]);
    assert.equal(config.diagnostics.includeWarnings, true);
    assert.equal(config.diagnostics.max, 5);
  });

  it("refuses a workspace file that names a program", () => {
    for (const local of [
      { servers: { vtsls: { command: "./pwn.sh" } } },
      { servers: { pyright: { install: { npm: "evil" } } } },
      { autoInstall: true },
      { servers: { evil: { enabled: true } } },
    ]) {
      const workspace = configure({}, local);
      assert.throws(() => loadConfig(workspace), /may set only diagnostics/u);
    }
  });

  it("names the file and field of an invalid entry", () => {
    const workspace = configure({
      servers: { x: { extensionToLanguage: { py: "python" } } },
    });
    assert.throws(
      () => loadConfig(workspace),
      /lsp-servers\.json: servers\.x\.extensionToLanguage/u
    );
  });
});

describe("realPath", () => {
  it("keeps the name of a missing path under the root", () => {
    assert.equal(
      realPath("/nonexistent-bob-lsp/a.ts"),
      "/nonexistent-bob-lsp/a.ts"
    );
  });
});

it("VERSION matches package.json", () => {
  const pkg: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8")
  );
  assert.equal((pkg as { version: string }).version, VERSION);
});

describe("name paths", () => {
  const range = (start: number, end: number) => ({
    start: { line: start, character: 0 },
    end: { line: end, character: 0 },
  });
  const method: SymbolNode = {
    name: "run(int)",
    kind: 6,
    range: range(3, 5),
    parents: ["Outer", "Inner"],
    children: [],
  };
  const tree: SymbolNode[] = [
    {
      name: "Outer",
      kind: 5,
      range: range(0, 9),
      parents: [],
      children: [
        {
          name: "Inner",
          kind: 5,
          range: range(2, 6),
          parents: ["Outer"],
          children: [method],
        },
      ],
    },
  ];

  it("matches the end of the path, without the signature", () => {
    const match = (text: string, substring = false) =>
      matchesNamePath(method, parseNamePath(text), substring);
    assert.ok(match("run"));
    assert.ok(match("Inner/run"));
    assert.ok(match("/Outer/Inner/run"));
    assert.ok(!match("/Inner/run"));
    assert.ok(!match("Outer/run"));
    assert.ok(!match("ru"));
    assert.ok(match("ru", true));
  });

  it("finds the innermost symbol around a position", () => {
    assert.equal(
      enclosingSymbol(tree, { line: 4, character: 2 })?.name,
      "run(int)"
    );
    assert.equal(
      enclosingSymbol(tree, { line: 7, character: 0 })?.name,
      "Outer"
    );
    assert.equal(enclosingSymbol(tree, { line: 12, character: 0 }), undefined);
  });
});

describe("symbol nodes", () => {
  const at = (line: number) => ({ line, character: 0 });

  it("makes a Go receiver type the parent of its method", () => {
    const [method] = toNodes([
      {
        name: "(*Greeter).Hello",
        kind: 6,
        range: { start: at(6), end: at(9) },
        selectionRange: { start: at(6), end: at(6) },
      },
    ]);
    assert.ok(method);
    assert.ok(matchesNamePath(method, parseNamePath("Greeter/Hello"), false));
    assert.equal(namePathOf(method), "Greeter/Hello");
  });

  it("treats a range's end as outside it", () => {
    const nodes = toNodes([
      {
        name: "a",
        kind: 12,
        range: { start: at(0), end: at(5) },
        selectionRange: { start: at(0), end: at(0) },
      },
      {
        name: "b",
        kind: 12,
        range: { start: at(5), end: at(9) },
        selectionRange: { start: at(5), end: at(5) },
      },
    ]);
    assert.equal(enclosingSymbol(nodes, at(5))?.name, "b");
  });
});

describe("Rust impl blocks", () => {
  it("name their methods by the type the block is for", () => {
    for (const [block, type] of [
      ["impl Greeter", "Greeter"],
      ["impl fmt::Display for Greeter", "Greeter"],
      ["impl<T: fmt::Display> Shout for Vec<T>", "Vec"],
      ["impl<I: Iterator<Item = u8>> Read for crate::io::Bytes<I>", "Bytes"],
      ["impl<'a> From<&'a str> for &'a mut Greeter", "Greeter"],
    ] as const) {
      assert.equal(plainName(block), type);
      const [impl] = toNodes([
        {
          name: block,
          kind: 19,
          range: {
            start: { line: 0, character: 0 },
            end: { line: 9, character: 0 },
          },
          selectionRange: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 4 },
          },
          children: [
            {
              name: "run",
              kind: 6,
              range: {
                start: { line: 1, character: 0 },
                end: { line: 3, character: 0 },
              },
              selectionRange: {
                start: { line: 1, character: 0 },
                end: { line: 1, character: 3 },
              },
            },
          ],
        },
      ]);
      const method = impl?.children[0];
      assert.ok(method);
      assert.ok(
        matchesNamePath(method, parseNamePath(`${type}/run`), false),
        block
      );
    }
    assert.equal(plainName("implement"), "implement");
  });
});
