/** autoInstall, with a stub npm that counts its runs instead of installing anything. */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { realPath } from "../src/paths.ts";
import { bobHome, hook, project } from "./helpers.ts";

const sleep = async (ms: number) =>
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

it("starts one background install when two sessions start together", async () => {
  const bin = realPath(mkdtempSync(join(tmpdir(), "bob-lsp-bin-")));
  const count = join(bin, "runs");
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\necho "$@" >> '${count}'\nsleep 2\n`
  );
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(
    join(bobHome, "lsp-servers.json"),
    JSON.stringify({
      autoInstall: true,
      servers: {
        ghost: {
          label: "Ghost",
          command: "ghost-language-server",
          extensionToLanguage: { ".ghost": "ghost" },
          install: { npm: "ghost-language-server" },
        },
      },
    })
  );
  const workspace = project({ "a.ghost": "" });
  // Only the stub installer: no mise or real npm may run here.
  const env = { PATH: `${bin}:/usr/bin:/bin` };

  const first = hook("session-start", { cwd: workspace }, env);
  const second = hook("session-start", { cwd: workspace }, env);
  assert.match(first, /installing ghost in the background/u);
  assert.match(second, /installing ghost in the background/u);

  await sleep(500);
  assert.ok(existsSync(count), "the stub npm did not run");
  assert.deepEqual(readFileSync(count, "utf-8").trim().split("\n"), [
    "install --global ghost-language-server",
  ]);
});
