import { existsSync } from "node:fs";
import { basename, join } from "node:path";

import type { ServerDef } from "../catalog.ts";
import type { Config } from "../config.ts";
import { displayPath, extensionOf, findRoot, serversFor } from "../paths.ts";
import { errorMessage } from "../util.ts";
import { LspServer, NotInstalledError } from "./server.ts";
import type { Log } from "./server.ts";
import type { Diagnostic } from "./types.ts";

/** A request bob-lsp cannot route: no server for the file type, or no project root. */
export class NoServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoServerError";
  }
}

interface Candidate {
  def: ServerDef;
  root: string;
}

/** The language servers of one workspace, started on first use, one per server and project root. */
export class LspManager {
  readonly workspace: string;
  readonly config: Config;
  private readonly log: Log;
  private readonly starting = new Map<string, Promise<LspServer>>();
  private readonly started = new Set<LspServer>();

  constructor(workspace: string, config: Config, log: Log) {
    this.workspace = workspace;
    this.config = config;
    this.log = log;
  }

  private candidates(file: string): Candidate[] {
    const found: Candidate[] = [];
    for (const def of serversFor(this.config.servers, file)) {
      const root = findRoot(def, this.workspace, file);
      if (root !== undefined) {
        found.push({ def, root });
      }
    }
    return found;
  }

  private async server({ def, root }: Candidate): Promise<LspServer> {
    const key = `${def.id}\0${root}`;
    let server = this.starting.get(key);
    if (!server) {
      server = LspServer.start(def, root, this.log).then((started) => {
        this.started.add(started);
        started.onExit = () => {
          this.started.delete(started);
          this.starting.delete(key);
        };
        return started;
      });
      server.catch(() => this.starting.delete(key));
      this.starting.set(key, server);
    }
    return await server;
  }

  /** The server that answers navigation requests for `file`: the first installed one that serves it. */
  async primary(file: string): Promise<LspServer> {
    const all = serversFor(this.config.servers, file);
    if (all.length === 0) {
      const kind = extensionOf(file) || basename(file);
      throw new NoServerError(
        `no language server is configured for ${kind} files`
      );
    }
    const candidates = this.candidates(file);
    if (candidates.length === 0) {
      const markers = [...new Set(all.flatMap((def) => def.rootMarkers))].join(
        ", "
      );
      throw new NoServerError(
        `no project root found for ${displayPath(this.workspace, file)} (${all.map((def) => def.id).join(", ")} looks for ${markers})`
      );
    }
    let missing: NotInstalledError | undefined;
    for (const candidate of candidates) {
      try {
        return await this.server(candidate);
      } catch (error) {
        if (!(error instanceof NotInstalledError)) {
          throw error;
        }
        missing ??= error;
      }
    }
    throw missing ?? new NoServerError("no language server available");
  }

  /**
   * The diagnostics every installed server reports for `file`. `served` is
   * false when no server could look at it, so that a caller can tell "no
   * errors" from "nobody checked". `known` is false when a server stayed
   * silent, so the items may be incomplete.
   */
  async diagnostics(
    file: string,
    timeoutMs: number
  ): Promise<{ items: Diagnostic[]; served: boolean; known: boolean }> {
    const results = await Promise.all(
      this.candidates(file).map(async (candidate) => {
        try {
          const server = await this.server(candidate);
          return await server.diagnostics(file, timeoutMs);
        } catch (error) {
          if (!(error instanceof NotInstalledError)) {
            this.log(`${candidate.def.id}: ${errorMessage(error)}`);
          }
          return null;
        }
      })
    );
    const served = results.filter((result) => result !== null);
    return {
      items: served.flatMap((result) => result.items),
      served: served.length > 0,
      known: served.every((result) => result.known),
    };
  }

  /** The servers running now. */
  running(): LspServer[] {
    return [...this.started].filter((server) => !server.exited);
  }

  /**
   * Starts the given servers at the workspace root when it is their project
   * root (one of their markers is there), so that the first request or edit
   * finds them warm. Missing servers are skipped.
   */
  async prewarm(ids: string[]): Promise<void> {
    const defs = this.config.servers.filter(
      (def) =>
        ids.includes(def.id) &&
        def.rootMarkers.some((marker) =>
          existsSync(join(this.workspace, marker))
        )
    );
    await Promise.allSettled(
      defs.map(async (def) => await this.server({ def, root: this.workspace }))
    );
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(
      this.running().map(async (server) => {
        await server.stop();
      })
    );
  }
}
