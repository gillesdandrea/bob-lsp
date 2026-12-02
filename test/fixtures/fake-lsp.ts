/**
 * A language server for tests, to reproduce timing the real ones show only
 * sometimes. Each line holding `ERROR <name>` is an error named <name>.
 *
 * FAKE_LSP_DELAY_MS     delay before publishing a version's diagnostics (0)
 * FAKE_LSP_VERSIONS     "0" to publish without version numbers
 * FAKE_LSP_INIT_MS      delay before answering initialize (0)
 * FAKE_LSP_LOG          file to append every notification method and uri to
 */
import { appendFileSync } from "node:fs";

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";

const delayMs = Number(process.env.FAKE_LSP_DELAY_MS ?? "0");
const versions = process.env.FAKE_LSP_VERSIONS !== "0";
const initMs = Number(process.env.FAKE_LSP_INIT_MS ?? "0");
const logFile = process.env.FAKE_LSP_LOG;

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout)
);

const sleep = async (ms: number) =>
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function log(method: string, uri = ""): void {
  if (logFile !== undefined) {
    appendFileSync(logFile, `${method} ${uri}\n`);
  }
}

function diagnosticsOf(text: string) {
  return text.split("\n").flatMap((line, index) => {
    const match = /ERROR (\w+)/u.exec(line);
    return match
      ? [
          {
            range: {
              start: { line: index, character: match.index },
              end: { line: index, character: match.index + match[0].length },
            },
            severity: 1,
            source: "fake",
            message: match[1],
          },
        ]
      : [];
  });
}

function publish(uri: string, version: number, text: string): void {
  // The text is captured now: a late publish describes the old version.
  const diagnostics = diagnosticsOf(text);
  setTimeout(() => {
    void connection.sendNotification("textDocument/publishDiagnostics", {
      uri,
      ...(versions && { version }),
      diagnostics,
    });
  }, delayMs);
}

connection.onRequest("initialize", async () => {
  await sleep(initMs);
  return { capabilities: { textDocumentSync: 1, hoverProvider: true } };
});
connection.onRequest("shutdown", () => null);
connection.onRequest("textDocument/hover", () => ({ contents: "fake" }));
connection.onNotification("exit", () => process.exit(0));
connection.onNotification(
  "textDocument/didOpen",
  (params: {
    textDocument: { uri: string; version: number; text: string };
  }) => {
    const { uri, version, text } = params.textDocument;
    log("didOpen", uri);
    publish(uri, version, text);
  }
);
connection.onNotification(
  "textDocument/didChange",
  (params: {
    textDocument: { uri: string; version: number };
    contentChanges: { text: string }[];
  }) => {
    const { uri, version } = params.textDocument;
    log("didChange", uri);
    publish(uri, version, params.contentChanges.at(-1)?.text ?? "");
  }
);
connection.onNotification((method: string) => {
  log(method);
});
connection.listen();
