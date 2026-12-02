/**
 * A language server for tests, to reproduce timing the real ones show only
 * sometimes. Each line holding `ERROR <name>` is an error named <name>.
 * Each line `def <name>` is a symbol, nested by two spaces of indentation;
 * it ends where the next symbol at its level or above begins. A file holding
 * FAIL_OUTLINE fails documentSymbol. References are whole-word occurrences
 * in the root's .fake files.
 *
 * FAKE_LSP_DELAY_MS     delay before publishing a version's diagnostics (0)
 * FAKE_LSP_VERSIONS     "0" to publish without version numbers
 * FAKE_LSP_INIT_MS      delay before answering initialize (0)
 * FAKE_LSP_LOG          file to append every notification method and uri to
 * FAKE_LSP_FLAT         "1" to answer documentSymbol with flat SymbolInformation
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createMessageConnection,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";

const delayMs = Number(process.env.FAKE_LSP_DELAY_MS ?? "0");
const versions = process.env.FAKE_LSP_VERSIONS !== "0";
const initMs = Number(process.env.FAKE_LSP_INIT_MS ?? "0");
const logFile = process.env.FAKE_LSP_LOG;
const flat = process.env.FAKE_LSP_FLAT === "1";
let root = process.cwd();
const texts = new Map<string, string>();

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

interface FakeSymbol {
  name: string;
  line: number;
  end: number;
  children: FakeSymbol[];
}

/** The `def` lines of a text, as a tree; each ends before the next one at its level or above. */
function symbolsOf(text: string): FakeSymbol[] {
  const lines = text.split("\n");
  const roots: FakeSymbol[] = [];
  const stack: { symbol: FakeSymbol; indent: number }[] = [];
  for (const [line, content] of lines.entries()) {
    const match = /^( *)def (\w+)/u.exec(content);
    if (match === null) {
      continue;
    }
    const indent = match[1]?.length ?? 0;
    while ((stack.at(-1)?.indent ?? -1) >= indent) {
      const done = stack.pop();
      if (done) {
        done.symbol.end = line;
      }
    }
    const symbol = {
      name: match[2] ?? "",
      line,
      // The last symbols run to the end of the text, not past its final newline.
      end: text.endsWith("\n") ? lines.length - 1 : lines.length,
      children: [],
    };
    (stack.at(-1)?.symbol.children ?? roots).push(symbol);
    stack.push({ symbol, indent });
  }
  return roots;
}

/** LSP ranges end exclusively: a symbol runs to the start of the line that ends it. */
const rangeOf = (symbol: FakeSymbol) => ({
  start: { line: symbol.line, character: 0 },
  end: { line: symbol.end, character: 0 },
});

function documentSymbols(symbols: FakeSymbol[]): unknown[] {
  return symbols.map((symbol) => ({
    name: symbol.name,
    kind: 12,
    range: rangeOf(symbol),
    selectionRange: rangeOf(symbol),
    children: documentSymbols(symbol.children),
  }));
}

function flatSymbols(
  symbols: FakeSymbol[],
  uri: string,
  container?: string
): unknown[] {
  return symbols.flatMap((symbol) => [
    {
      name: symbol.name,
      kind: 12,
      location: { uri, range: rangeOf(symbol) },
      ...(container !== undefined && { containerName: container }),
    },
    ...flatSymbols(symbol.children, uri, symbol.name),
  ]);
}

/** The root's .fake files, with the open ones' current text. */
function workspaceFiles(): { uri: string; text: string }[] {
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".fake"))
    .map((name) => {
      const uri = pathToFileURL(join(root, name)).href;
      return {
        uri,
        text: texts.get(uri) ?? readFileSync(join(root, name), "utf-8"),
      };
    });
}

connection.onRequest("initialize", async (params: { rootUri?: string }) => {
  await sleep(initMs);
  if (params.rootUri !== undefined) {
    root = fileURLToPath(params.rootUri);
  }
  return {
    capabilities: {
      textDocumentSync: 1,
      hoverProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      referencesProvider: true,
    },
  };
});
connection.onRequest(
  "textDocument/documentSymbol",
  (params: { textDocument: { uri: string } }) => {
    const { uri } = params.textDocument;
    const text = texts.get(uri) ?? readFileSync(fileURLToPath(uri), "utf-8");
    if (text.includes("FAIL_OUTLINE")) {
      throw new ResponseError(-32_603, "outline failed");
    }
    const symbols = symbolsOf(text);
    return flat ? flatSymbols(symbols, uri) : documentSymbols(symbols);
  }
);
connection.onRequest("workspace/symbol", (params: { query: string }) =>
  workspaceFiles().flatMap(({ uri, text }) =>
    flatSymbols(symbolsOf(text), uri).filter((symbol) =>
      (symbol as { name: string }).name.includes(params.query)
    )
  )
);
connection.onRequest(
  "textDocument/references",
  (params: {
    textDocument: { uri: string };
    position: { line: number; character: number };
  }) => {
    const text = texts.get(params.textDocument.uri) ?? "";
    const line = text.split("\n")[params.position.line] ?? "";
    const word = /\w+/gu;
    let name = "";
    for (let match = word.exec(line); match !== null; match = word.exec(line)) {
      if (
        match.index <= params.position.character &&
        params.position.character <= match.index + match[0].length
      ) {
        name = match[0];
      }
    }
    return workspaceFiles().flatMap(({ uri, text: content }) =>
      content.split("\n").flatMap((source, index) => {
        const found = new RegExp(`\\b${name}\\b`, "u").exec(source);
        return found === null
          ? []
          : [
              {
                uri,
                range: {
                  start: { line: index, character: found.index },
                  end: { line: index, character: found.index + name.length },
                },
              },
            ];
      })
    );
  }
);
connection.onRequest("shutdown", () => null);
connection.onRequest("textDocument/hover", () => ({ contents: "fake" }));
connection.onNotification("exit", () => process.exit(0));
connection.onNotification(
  "textDocument/didOpen",
  (params: {
    textDocument: { uri: string; version: number; text: string };
  }) => {
    const { uri, version, text } = params.textDocument;
    texts.set(uri, text);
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
    texts.set(uri, params.contentChanges.at(-1)?.text ?? "");
    publish(uri, version, params.contentChanges.at(-1)?.text ?? "");
  }
);
connection.onNotification(
  "textDocument/didClose",
  (params: { textDocument: { uri: string } }) => {
    texts.delete(params.textDocument.uri);
    log("didClose", params.textDocument.uri);
  }
);
connection.onNotification((method: string) => {
  log(method);
});
connection.listen();
