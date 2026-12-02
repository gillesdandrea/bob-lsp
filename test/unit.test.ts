import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { CATALOG } from "../src/catalog.ts";
import { loadConfig } from "../src/config.ts";
import {
  formatDiagnostic,
  newDiagnostics,
  reportable,
} from "../src/diagnostics.ts";
import type { Diagnostic } from "../src/lsp/types.ts";
import { findRoot, realPath } from "../src/paths.ts";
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
  it("merges the workspace file over the catalog", () => {
    const workspace = scratch();
    mkdirSync(join(workspace, ".bob"));
    writeFileSync(
      join(workspace, ".bob", "lsp-servers.json"),
      JSON.stringify({
        diagnostics: { includeWarnings: true },
        servers: {
          pyright: { enabled: false },
          ruff: {
            command: "ruff",
            args: ["server"],
            extensionToLanguage: { ".py": "python" },
          },
          gopls: { args: ["-remote=auto"] },
        },
      })
    );
    const config = loadConfig(workspace);
    const ids = config.servers.map((def) => def.id);
    assert.ok(!ids.includes("pyright"));
    assert.equal(ids.at(-1), "ruff");
    assert.deepEqual(config.servers.find((def) => def.id === "gopls")?.args, [
      "-remote=auto",
    ]);
    assert.equal(config.diagnostics.includeWarnings, true);
    assert.equal(config.diagnostics.max, 20);
  });

  it("names the file and field of an invalid entry", () => {
    const workspace = scratch();
    mkdirSync(join(workspace, ".bob"));
    writeFileSync(
      join(workspace, ".bob", "lsp-servers.json"),
      JSON.stringify({
        servers: { x: { extensionToLanguage: { py: "python" } } },
      })
    );
    assert.throws(
      () => loadConfig(workspace),
      /servers\.x\.extensionToLanguage/u
    );
  });
});

it("VERSION matches package.json", () => {
  const pkg: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8")
  );
  assert.equal((pkg as { version: string }).version, VERSION);
});
