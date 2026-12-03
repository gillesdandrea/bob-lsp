/**
 * Timing cases, against test/fixtures/fake-lsp.ts: a server that publishes
 * late, publishes without versions, or starts slowly.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { CATALOG } from "../src/catalog.ts";
import type { ServerDef } from "../src/catalog.ts";
import { LspServer, toUri } from "../src/lsp/server.ts";
import { realPath } from "../src/paths.ts";
import { Bridge, bobHome, hook, project } from "./helpers.ts";

const FAKE = new URL("fixtures/fake-lsp.ts", import.meta.url).pathname;

const fakeServer = {
  label: "Fake",
  command: process.execPath,
  args: [FAKE],
  extensionToLanguage: { ".fake": "fake" },
  rootMarkers: [],
};

writeFileSync(
  join(bobHome, "lsp-servers.json"),
  JSON.stringify({
    diagnostics: { baselineTimeoutMs: 300, timeoutMs: 4000 },
    servers: { fake: fakeServer },
  })
);

const sleep = async (ms: number) =>
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const bridges: Bridge[] = [];

after(async () => {
  await Promise.all(
    bridges.map(async (bridge) => {
      await bridge.close();
    })
  );
});

/** Opens a bridge on a project holding a.fake with one error, as Bob would. */
async function session(fakeEnv: NodeJS.ProcessEnv) {
  const workspace = project({ "a.fake": "x\nERROR old\n" });
  const bridge = new Bridge(workspace, fakeEnv);
  bridges.push(bridge);
  await bridge.initialize();
  const input = {
    cwd: workspace,
    tool_name: "write_file",
    tool_input: { path: "a.fake" },
  };
  return {
    bridge,
    pre: () => hook("pre-tool-use", input),
    edit: () => {
      writeFileSync(join(workspace, "a.fake"), "x\nERROR old\nERROR fresh\n");
    },
    post: () => hook("post-tool-use", input),
  };
}

describe("edit reports against a slow server", () => {
  it("does not call old errors new when the server said nothing before the edit", async () => {
    const { pre, edit, post } = await session({ FAKE_LSP_DELAY_MS: "1500" });
    pre();
    edit();
    const report = post();
    assert.match(report, /fresh/u);
    assert.doesNotMatch(report, /introduced by this edit/u);
    assert.match(report, /some may predate it/u);
  });

  it("does not take a late publish of the old text, from a server without versions, for the new one", async () => {
    const { pre, edit, post } = await session({
      FAKE_LSP_DELAY_MS: "1500",
      FAKE_LSP_VERSIONS: "0",
    });
    pre();
    edit();
    assert.match(post(), /fresh/u);
  });

  it("waits for one publish when a late baseline opened the file with its edited text", async () => {
    // The server starts after the baseline gave up, so the bridge opens the
    // file once the edit is on disk: no replaced text, no late publish of it.
    const { pre, edit, post } = await session({
      FAKE_LSP_INIT_MS: "1000",
      FAKE_LSP_DELAY_MS: "500",
      FAKE_LSP_VERSIONS: "0",
    });
    pre();
    edit();
    assert.match(post(), /fresh/u);
  });

  it("drops a baseline that finishes after its hook gave up", async () => {
    const { pre, edit, post } = await session({ FAKE_LSP_INIT_MS: "2500" });
    pre();
    edit();
    // The server finishes starting, and an abandoned baseline would finish with it.
    await sleep(3000);
    assert.match(post(), /fresh/u);
  });
});

describe("the lsp tool", () => {
  it("rejects a file that does not exist", async () => {
    const { bridge } = await session({});
    const result = await bridge.lsp({
      operation: "diagnostics",
      filePath: "missing.fake",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /does not exist/u);
  });

  it("keeps working when the socket directory is unusable", async () => {
    const runDir = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-shared-")));
    chmodSync(runDir, 0o755);
    const workspace = project({ "a.fake": "ERROR old\n" });
    const bridge = new Bridge(workspace, { BOB_LSP_RUN_DIR: runDir });
    bridges.push(bridge);
    await bridge.initialize();
    assert.deepEqual(await bridge.tools(), ["lsp"]);
    assert.match(
      await bridge.text({ operation: "diagnostics", filePath: "a.fake" }),
      /old/u
    );
  });
});

it("opens a file once when two requests sync it at the same time", async () => {
  const workspace = project({ "a.fake": "ERROR old\n" });
  const log = join(mkdtempSync(join(tmpdir(), "bob-lsp-log-")), "fake.log");
  const def: ServerDef = {
    ...CATALOG[0],
    ...fakeServer,
    id: "fake",
    enabled: true,
    excludeMarkers: [],
    fallback: "workspace",
    publishesWhenClean: true,
    install: {},
    env: { FAKE_LSP_LOG: log },
  };
  const server = await LspServer.start(def, workspace, () => {});
  const file = join(workspace, "a.fake");
  await Promise.all([server.sync(file), server.sync(file), server.sync(file)]);
  await sleep(200);
  await server.stop();
  const opens = readFileSync(log, "utf-8")
    .split("\n")
    .filter((line) => line === `didOpen ${toUri(file)}`);
  assert.equal(opens.length, 1);
});

describe("in Bob IDE", () => {
  const ide = { VSCODE_CRASH_REPORTER_PROCESS_TYPE: "extensionHost" };

  it("offers no tool when Bob passes the IDE marker", async () => {
    const workspace = project({ "a.fake": "ERROR old\n" });
    const bridge = new Bridge(workspace, {
      BOB_LSP_BOB_PROCESS_TYPE: "extensionHost",
    });
    bridges.push(bridge);
    await bridge.initialize();
    assert.deepEqual(await bridge.tools(), []);
  });

  it("serves when Bob Shell leaves the marker unexpanded", async () => {
    const workspace = project({ "a.fake": "ERROR old\n" });
    const bridge = new Bridge(workspace, {
      // What Bob Shell passes: it leaves a reference to an unset variable as is.
      BOB_LSP_BOB_PROCESS_TYPE: [
        "$",
        "{env:VSCODE_CRASH_REPORTER_PROCESS_TYPE}",
      ].join(""),
    });
    bridges.push(bridge);
    await bridge.initialize();
    assert.deepEqual(await bridge.tools(), ["lsp"]);
  });

  it("keeps the hooks silent", () => {
    const workspace = project({ "a.fake": "x\n" });
    const input = {
      cwd: workspace,
      tool_name: "write_file",
      tool_input: { path: "a.fake" },
    };
    assert.equal(hook("session-start", { cwd: workspace }, ide), "");
    assert.equal(hook("pre-tool-use", input, ide), "");
    writeFileSync(join(workspace, "a.fake"), "ERROR fresh\n");
    assert.equal(hook("post-tool-use", input, ide), "");
  });
});

describe("symbols", () => {
  const files = {
    "a.fake":
      "def Greeter\n  def hello\n    greet\n    def inner\ndef greet\n  x\n",
    "b.fake": "def caller\n  greet\n",
    "broken.fake": "FAIL_OUTLINE\ndef hello\ngreet\n",
  };

  async function open(
    extra: Record<string, string>,
    fakeEnv: NodeJS.ProcessEnv = {}
  ) {
    const workspace = project({ ...files, ...extra });
    const bridge = new Bridge(workspace, fakeEnv);
    bridges.push(bridge);
    await bridge.initialize();
    return { bridge, workspace };
  }

  it("finds an exact name past the first 20 files of near matches", async () => {
    const near = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [
        `f${String(index).padStart(2, "0")}.fake`,
        `def solo_${index}\n`,
      ])
    );
    const { bridge } = await open({ ...near, "z.fake": "def solo\n" });
    const text = await bridge.text({
      operation: "findSymbol",
      filePath: "b.fake",
      namePath: "solo",
      workspace: true,
    });
    assert.match(text, /solo \(z\.fake/u);
  });

  it("keeps the other matches when one file's outline fails", async () => {
    const { bridge } = await open({});
    const text = await bridge.text({
      operation: "findSymbol",
      filePath: "b.fake",
      namePath: "hello",
      workspace: true,
    });
    assert.match(text, /Greeter\/hello \(a\.fake/u);
    assert.match(text, /broken\.fake/u);
  });

  it("does not call references top level when their file has no outline", async () => {
    const { bridge } = await open({});
    const text = await bridge.text({
      operation: "findReferences",
      filePath: "a.fake",
      symbol: "greet",
    });
    assert.match(text, /^broken\.fake\n {2}\(not grouped\)/mu);
  });

  it("groups by the innermost symbol, from a flat outline too", async () => {
    for (const fakeEnv of [{}, { FAKE_LSP_FLAT: "1" }]) {
      const { bridge } = await open({}, fakeEnv);
      const text = await bridge.text({
        operation: "findReferences",
        filePath: "a.fake",
        symbol: "greet",
      });
      assert.match(
        text,
        /^ {2}Function Greeter\/hello \(2-4\)\n {4}3:5: greet$/mu
      );
    }
  });

  it("lists only top-level symbols at depth 0, from a flat outline too", async () => {
    const { bridge } = await open({}, { FAKE_LSP_FLAT: "1" });
    const text = await bridge.text({
      operation: "documentSymbol",
      filePath: "a.fake",
      depth: 0,
    });
    assert.equal(text, "Function Greeter (1-4)\nFunction greet (5-6)");
  });

  it("shows children of a nested match by name", async () => {
    const { bridge } = await open({});
    const text = await bridge.text({
      operation: "findSymbol",
      filePath: "a.fake",
      namePath: "Greeter/hello",
      depth: 1,
    });
    assert.match(text, /^ {2}Function inner \(4\)$/mu);
  });

  it("closes the files it opened only to read their outline", async () => {
    const log = join(mkdtempSync(join(tmpdir(), "bob-lsp-log-")), "fake.log");
    const { bridge, workspace } = await open({}, { FAKE_LSP_LOG: log });
    await bridge.text({
      operation: "findReferences",
      filePath: "a.fake",
      symbol: "greet",
    });
    const entries = readFileSync(log, "utf-8").split("\n");
    assert.ok(entries.includes(`didClose ${toUri(join(workspace, "b.fake"))}`));
    assert.ok(
      !entries.includes(`didClose ${toUri(join(workspace, "a.fake"))}`)
    );
  });

  it("fences a body that holds backticks, without carriage returns", async () => {
    const { bridge } = await open({
      "c.fake": "def doc\r\n  ``` not the end\r\ndef next\r\n",
    });
    const text = await bridge.text({
      operation: "findSymbol",
      filePath: "c.fake",
      namePath: "doc",
      includeBody: true,
    });
    assert.equal(
      text,
      "Function doc (c.fake:1-2)\n````\ndef doc\n  ``` not the end\n````"
    );
  });
});
