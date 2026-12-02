import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CancellationTokenSource,
  createMessageConnection,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";
import type { MessageConnection } from "vscode-jsonrpc/node";

import type { ServerDef } from "../catalog.ts";
import { extensionOf, which } from "../paths.ts";
import { errorMessage, isRecord } from "../util.ts";
import { VERSION } from "../version.ts";
import type { Diagnostic, ServerCapabilities } from "./types.ts";

const INITIALIZE_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** After a server publishes a file's diagnostics, how long to wait for a follow-up before taking them. */
const QUIET_MS = 300;
/** How long a server that publishes nothing for clean files gets to report errors after an edit. */
const SILENT_CLEAN_MS = 2000;
/** How long after its start a server that gives no sign of having loaded the project counts as ready anyway. */
const READY_CAP_MS = 20_000;
const CONTENT_MODIFIED = -32_801;
const SERVER_CANCELLED = -32_802;
const RETRIES = 3;

export class NotInstalledError extends Error {
  readonly def: ServerDef;

  constructor(def: ServerDef) {
    super(`${def.command}, the ${def.label} language server, is not installed`);
    this.name = "NotInstalledError";
    this.def = def;
  }
}

interface OpenDocument {
  version: number;
  text: string;
}

interface Published {
  items: Diagnostic[];
  version?: number;
  seq: number;
}

export type Log = (message: string) => void;

export function toUri(path: string): string {
  return pathToFileURL(path).href;
}

export function fromUri(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}

/** The value at a dotted section of the settings, for workspace/configuration. */
function section(
  settings: Record<string, unknown> | undefined,
  name: string | undefined
): unknown {
  if (settings === undefined) {
    return null;
  }
  if (name === undefined || name === "") {
    return settings;
  }
  let value: unknown = settings;
  for (const key of name.split(".")) {
    if (!isRecord(value)) {
      return null;
    }
    value = value[key];
  }
  return value ?? null;
}

const sleep = async (ms: number): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

/** One running language server, for one project root. */
export class LspServer {
  readonly def: ServerDef;
  readonly root: string;
  capabilities: ServerCapabilities = {};
  exited = false;
  onExit: (() => void) | undefined;

  private readonly process: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private readonly log: Log;
  private readonly documents = new Map<string, OpenDocument>();
  private readonly published = new Map<string, Published>();
  private readonly waiters = new Set<() => void>();
  private readonly registrations = new Set<string>();
  private readonly stderrTail: string[] = [];
  private seq = 0;
  private readonly progress = new Set<number | string>();
  private statusSeen = false;
  private markReady: () => void = () => {};
  private readonly readySignal = new Promise<void>((resolve) => {
    this.markReady = resolve;
  });

  private constructor(def: ServerDef, root: string, command: string, log: Log) {
    this.def = def;
    this.root = root;
    this.log = log;
    this.process = spawn(command, def.args, {
      cwd: root,
      env: { ...process.env, ...def.env },
    });
    this.process.stderr.setEncoding("utf-8");
    this.process.stderr.on("data", (chunk: string) => {
      this.stderrTail.push(...chunk.split("\n").filter(Boolean));
      this.stderrTail.splice(0, Math.max(0, this.stderrTail.length - 20));
    });
    this.process.on("exit", (code, signal) => {
      this.exited = true;
      this.log(`${def.id} (${root}) exited: ${signal ?? code}`);
      this.connection.dispose();
      this.onExit?.();
    });
    this.connection = createMessageConnection(
      new StreamMessageReader(this.process.stdout),
      new StreamMessageWriter(this.process.stdin)
    );
    this.handleServerMessages();
    setTimeout(() => {
      this.markReady();
    }, READY_CAP_MS).unref();
    this.connection.listen();
  }

  /** Starts the server for `root` and completes the initialize handshake. */
  static async start(
    def: ServerDef,
    root: string,
    log: Log
  ): Promise<LspServer> {
    const command = which(def.command);
    if (command === undefined) {
      throw new NotInstalledError(def);
    }
    const server = new LspServer(def, root, command, log);
    const spawnError = new Promise<never>((_resolve, reject) => {
      server.process.once("error", (error) => {
        reject(error);
      });
    });
    try {
      const result = await Promise.race([
        server.request<{ capabilities?: ServerCapabilities }>(
          "initialize",
          server.initializeParams(),
          INITIALIZE_TIMEOUT_MS
        ),
        spawnError,
      ]);
      server.capabilities = result.capabilities ?? {};
    } catch (error) {
      server.kill();
      const tail = server.stderrTail.slice(-5).join("\n");
      throw new Error(
        `${def.id} failed to start in ${root}: ${errorMessage(error)}${tail === "" ? "" : `\n${tail}`}`,
        { cause: error }
      );
    }
    void server.connection.sendNotification("initialized", {});
    void server.connection.sendNotification(
      "workspace/didChangeConfiguration",
      {
        settings: def.settings ?? {},
      }
    );
    log(`${def.id} started in ${root}`);
    return server;
  }

  private initializeParams() {
    const rootUri = toUri(this.root);
    return {
      processId: process.pid,
      clientInfo: { name: "bob-lsp", version: VERSION },
      rootUri,
      rootPath: this.root,
      workspaceFolders: [{ uri: rootUri, name: basename(this.root) }],
      initializationOptions: this.def.initializationOptions,
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        window: { workDoneProgress: true },
        experimental: { serverStatusNotification: true },
        workspace: {
          configuration: true,
          workspaceFolders: true,
          didChangeConfiguration: { dynamicRegistration: false },
          symbol: { dynamicRegistration: false },
          diagnostics: { refreshSupport: false },
        },
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: true },
          publishDiagnostics: {
            relatedInformation: false,
            versionSupport: true,
          },
          diagnostic: {
            dynamicRegistration: false,
            relatedDocumentSupport: false,
          },
          definition: { linkSupport: true },
          implementation: { linkSupport: true },
          references: {},
          hover: { contentFormat: ["markdown", "plaintext"] },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          callHierarchy: {},
        },
      },
    };
  }

  private handleServerMessages(): void {
    const conn = this.connection;
    conn.onRequest(
      "workspace/configuration",
      (params: { items?: { section?: string }[] }) =>
        (params.items ?? []).map((item) =>
          section(this.def.settings, item.section)
        )
    );
    conn.onRequest(
      "client/registerCapability",
      (params: { registrations?: { method: string }[] }) => {
        for (const registration of params.registrations ?? []) {
          this.registrations.add(registration.method);
        }
        return null;
      }
    );
    conn.onRequest(
      "client/unregisterCapability",
      (params: { unregisterations?: { method: string }[] }) => {
        for (const registration of params.unregisterations ?? []) {
          this.registrations.delete(registration.method);
        }
        return null;
      }
    );
    conn.onRequest("workspace/workspaceFolders", () => [
      { uri: toUri(this.root), name: basename(this.root) },
    ]);
    conn.onRequest("workspace/applyEdit", () => ({
      applied: false,
      failureReason: "bob-lsp is read-only",
    }));
    // window/workDoneProgress/create, window/showMessageRequest, the */refresh requests…
    conn.onRequest(() => null);
    conn.onNotification(
      "textDocument/publishDiagnostics",
      (params: {
        uri: string;
        version?: number;
        diagnostics: Diagnostic[];
      }) => {
        this.seq += 1;
        this.published.set(fromUri(params.uri), {
          items: params.diagnostics,
          version: params.version,
          seq: this.seq,
        });
        if (!this.statusSeen) {
          this.markReady();
        }
        for (const waiter of this.waiters) {
          waiter();
        }
      }
    );
    // rust-analyzer says when it has finished loading and indexing.
    conn.onNotification(
      "experimental/serverStatus",
      (params: { quiescent?: boolean }) => {
        this.statusSeen = true;
        if (params.quiescent === true) {
          this.markReady();
        }
      }
    );
    conn.onUnhandledProgress(({ token, value }) => {
      const kind = isRecord(value) ? value.kind : undefined;
      if (kind === "begin") {
        this.progress.add(token);
      } else if (kind === "end") {
        this.progress.delete(token);
        if (this.progress.size === 0 && !this.statusSeen) {
          this.markReady();
        }
      }
    });
    conn.onNotification(() => {});
    conn.onError(([error]) => {
      this.log(`${this.def.id}: ${error.message}`);
    });
  }

  /** A request, retried while the server answers that the content changed under it. */
  async request<T>(
    method: string,
    params: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const source = new CancellationTokenSource();
      const timer = setTimeout(() => {
        source.cancel();
      }, timeoutMs);
      try {
        return await Promise.race([
          this.connection.sendRequest<T>(method, params, source.token),
          new Promise<never>((_resolve, reject) => {
            source.token.onCancellationRequested(() => {
              reject(
                new Error(
                  `${this.def.id}: ${method} timed out after ${timeoutMs} ms`
                )
              );
            });
          }),
        ]);
      } catch (error) {
        const retry =
          error instanceof ResponseError &&
          (error.code === CONTENT_MODIFIED ||
            error.code === SERVER_CANCELLED) &&
          attempt < RETRIES;
        if (!retry) {
          throw error;
        }
        await sleep(300 * (attempt + 1));
      } finally {
        clearTimeout(timer);
        source.dispose();
      }
    }
  }

  /**
   * Brings the server's copy of `path` in line with the disk: opens it, sends
   * its new text, or closes it when it is gone. Bob edits files on disk, so
   * every request syncs its file first. True when the server's copy changed.
   */
  async sync(path: string): Promise<{ exists: boolean; changed: boolean }> {
    let text: string | undefined;
    try {
      text = await readFile(path, "utf-8");
    } catch {
      text = undefined;
    }
    const uri = toUri(path);
    const doc = this.documents.get(path);
    if (text === undefined) {
      if (doc) {
        void this.connection.sendNotification("textDocument/didClose", {
          textDocument: { uri },
        });
        this.documents.delete(path);
        this.published.delete(path);
      }
      return { exists: false, changed: Boolean(doc) };
    }
    if (!doc) {
      const languageId =
        this.def.extensionToLanguage[extensionOf(path)] ?? "plaintext";
      this.documents.set(path, { version: 1, text });
      void this.connection.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
      return { exists: true, changed: true };
    }
    if (doc.text === text) {
      return { exists: true, changed: false };
    }
    doc.version += 1;
    doc.text = text;
    void this.connection.sendNotification("textDocument/didChange", {
      textDocument: { uri, version: doc.version },
      contentChanges: [{ text }],
    });
    const sync = this.capabilities.textDocumentSync;
    const save = typeof sync === "object" ? sync.save : undefined;
    const includeText = typeof save === "object" && save.includeText === true;
    void this.connection.sendNotification("textDocument/didSave", {
      textDocument: { uri },
      ...(includeText && { text }),
    });
    return { exists: true, changed: true };
  }

  private supportsPull(): boolean {
    return (
      Boolean(this.capabilities.diagnosticProvider) ||
      this.registrations.has("textDocument/diagnostic")
    );
  }

  /** The diagnostics of `path` as it is on disk now. */
  async diagnostics(path: string, timeoutMs: number): Promise<Diagnostic[]> {
    const before = this.seq;
    const { exists, changed } = await this.sync(path);
    if (!exists) {
      return [];
    }
    await this.ready(timeoutMs);
    if (this.supportsPull()) {
      try {
        const report = await this.request<{
          kind?: string;
          items?: Diagnostic[];
        }>(
          "textDocument/diagnostic",
          { textDocument: { uri: toUri(path) } },
          timeoutMs
        );
        if (report?.kind === "full") {
          return report.items ?? [];
        }
      } catch (error) {
        this.log(
          `${this.def.id}: pull diagnostics failed, waiting for pushed ones: ${errorMessage(error)}`
        );
      }
    }
    const known = this.published.get(path);
    if (!changed && known) {
      return known.items;
    }
    const silentWhenClean =
      !this.def.publishesWhenClean &&
      (known === undefined || known.items.length === 0);
    await this.waitForPublish(
      path,
      before,
      silentWhenClean ? Math.min(timeoutMs, SILENT_CLEAN_MS) : timeoutMs
    );
    return this.published.get(path)?.items ?? [];
  }

  /**
   * Waits, at most `capMs`, until the server has loaded the project: it says
   * so (rust-analyzer's quiescent status), its progress reports have all
   * ended, or it has published diagnostics. Before that, answers are partial:
   * vtsls answers a definition with the import that brought the name in, and
   * rust-analyzer finds nothing. A server that gives none of these signs
   * counts as ready READY_CAP_MS after its start.
   */
  async ready(capMs = READY_CAP_MS): Promise<void> {
    await Promise.race([this.readySignal, sleep(capMs)]);
  }

  /** Resolves once the server has published diagnostics for the current text of `path` and gone quiet, or at the timeout. */
  private async waitForPublish(
    path: string,
    after: number,
    timeoutMs: number
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      let quiet: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(deadline);
        clearTimeout(quiet);
        this.waiters.delete(check);
        resolve();
      };
      const check = () => {
        const published = this.published.get(path);
        const version = this.documents.get(path)?.version ?? 0;
        const fresh =
          published !== undefined &&
          published.seq > after &&
          (published.version === undefined || published.version >= version);
        if (fresh) {
          clearTimeout(quiet);
          quiet = setTimeout(finish, QUIET_MS);
        }
      };
      const deadline = setTimeout(finish, timeoutMs);
      this.waiters.add(check);
      check();
    });
  }

  /** The diagnostics last received for `path`, without asking the server. */
  cachedDiagnostics(path: string): Diagnostic[] | undefined {
    return this.published.get(path)?.items;
  }

  async stop(): Promise<void> {
    if (this.exited) {
      return;
    }
    try {
      await this.request("shutdown", null, 2000);
      void this.connection.sendNotification("exit");
    } catch {
      // A server that does not answer shutdown is killed below.
    }
    await Promise.race([
      new Promise((resolve) => {
        this.process.once("exit", resolve);
      }),
      sleep(1000),
    ]);
    this.kill();
  }

  private kill(): void {
    if (!this.exited) {
      this.process.kill("SIGTERM");
    }
  }
}
