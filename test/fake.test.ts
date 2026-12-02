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
