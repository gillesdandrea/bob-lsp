# bob-lsp

bob-lsp gives IBM Bob Shell the code intelligence of language servers:
go to definition, find references, hover types, symbols, call hierarchy and
diagnostics. After each file Bob edits, it tells Bob which errors that edit
introduced.

Bob Shell 2.1.0 ships the start of LSP support (a server list and
`~/.bob/lsp.yaml`) but no client: nothing starts the servers. bob-lsp is a
Bob plugin that fills the gap with an MCP server and hooks, using the same
language servers Claude Code's LSP plugins run.

bob-lsp is unofficial and is not an IBM product.

## What Bob gets

- **An `lsp` tool** (read-only, approved without asking) with these
  operations: `goToDefinition`, `goToImplementation`, `findReferences`,
  `hover`, `documentSymbol`, `workspaceSymbol`, `incomingCalls`,
  `outgoingCalls`, `diagnostics`. Positions are a line plus a column or a
  symbol name, so Bob need not count characters.
- **Errors its edits introduce.** After `apply_diff`, `insert_content`,
  `search_and_replace` and `write_file`, Bob gets the new errors in the file
  it edited, compared with the file just before the edit. Errors that were
  already there are not repeated. A clean edit adds nothing.
- **A note at session start** naming the languages the tool serves in this
  folder, and the language servers it lacks with the command that installs
  each, for Bob to pass on.

```
bob-lsp: 1 problem introduced by this edit in main.py:
main.py:5:14 error [Pyright reportAssignmentType]: Type "str" is not assignable to declared type "int"
```

## Languages

| Server | Languages | Installs with |
|---|---|---|
| pyright | Python | mise, npm, uv, brew |
| vtsls | TypeScript, JavaScript | mise, npm |
| rust-analyzer | Rust | rustup, brew |
| gopls | Go | mise, go, brew |
| jdtls | Java | brew |
| clangd | C, C++, Objective-C | Xcode command line tools, brew |
| sourcekit-lsp | Swift | Xcode, Swift toolchain |
| bash-language-server | Shell | mise, npm, brew |
| lua-language-server | Lua | mise, brew |
| ruby-lsp | Ruby | gem |

Add others, or change these, in the [configuration](#configure).

## Requirements

- macOS or Linux
- Node.js 22.18 or later
- IBM Bob Shell 2.1 or later

## Install

```sh
npm install --global bob-lsp
bob-lsp enable
```

`bob-lsp enable` writes the plugin to `~/.bob/plugins/bob-lsp`, for every
folder; `bob-lsp enable --workspace` writes it to the current folder's
`.bob/plugins/bob-lsp` instead. Restart Bob to load it. Bob runs a
plugin's hooks only in folders you trust.

Then see what the current folder needs, and install it:

```sh
bob-lsp status         # the servers for this folder's languages, installed or not
bob-lsp install        # install the missing ones
bob-lsp install gopls  # or name them
```

`bob-lsp install` uses the first installer it finds, in the order mise,
npm, brew, rustup, go, cargo, uv, gem, and shows its output.
`--dry-run` prints the commands instead.

Run `bob-lsp enable` again after moving or reinstalling bob-lsp: the plugin
holds the paths to node and to bob-lsp.

### From a clone

```sh
git clone https://github.com/gillesdandrea/bob-lsp
cd bob-lsp
npm install
npm run build
node dist/cli.js enable
```

## Configure

`~/.bob/lsp-servers.json` applies everywhere; a folder's
`.bob/lsp-servers.json` applies on top of it. Every key is optional:

```json
{
  "autoInstall": false,
  "diagnostics": {
    "onEdit": true,
    "includeWarnings": false,
    "max": 20,
    "timeoutMs": 4000,
    "baselineTimeoutMs": 5000
  },
  "servers": {
    "pyright": { "enabled": false },
    "basedpyright": {
      "label": "Python",
      "command": "basedpyright-langserver",
      "args": ["--stdio"],
      "extensionToLanguage": { ".py": "python", ".pyi": "python" },
      "rootMarkers": ["pyproject.toml"],
      "install": { "uv": "basedpyright" }
    }
  }
}
```

- `autoInstall`: at session start, install the missing servers for the
  folder's languages in the background instead of only reporting them. The
  log goes to `/tmp/bob-lsp-<uid>/install.log`.
- `diagnostics.onEdit`: report the errors each edit introduces.
  `includeWarnings` adds new warnings. `max` caps one report.
  `timeoutMs` is how long to wait for a server's diagnostics after an edit;
  `baselineTimeoutMs`, how long an edit may wait while bob-lsp records the
  file's diagnostics before it.
- `servers`: an entry with a built-in id changes only the fields it names; a
  new id adds a server after the built-in ones. For a file type served
  twice, the first server answers `lsp` requests and both report
  diagnostics.

A server takes the fields of a Claude Code `.lsp.json` entry, `command`,
`args`, `env`, `extensionToLanguage`, `initializationOptions` and
`settings` (the answers to its `workspace/configuration` requests), plus:

| Field | Meaning | Default |
|---|---|---|
| `label` | Languages, for messages | the id |
| `enabled` | `false` turns a server off | `true` |
| `rootMarkers` | Files that mark a project root | none |
| `excludeMarkers` | Files that rule the server out, like `deno.json` | none |
| `fallback` | Without a marker: `workspace` serves the file from the workspace root, `none` not at all | `workspace` |
| `publishesWhenClean` | `false` for a server that sends nothing for a file without errors | `true` |
| `install` | Package for each installer: `mise`, `npm`, `brew`, `rustup`, `go`, `cargo`, `uv`, `gem` | none |
| `hint` | Install steps to show when no installer applies | none |

## How it works

`bob-lsp enable` writes a Bob plugin: `mcp.json` starts `bob-lsp mcp` for
each session, and `hooks/hooks.json` runs `bob-lsp hook` at session start
and around each edit.

The MCP server is the bridge. It starts a language server the first time a
file of its language is used, one per server and project root, found by
walking up from the file to the nearest root marker. At startup it warms
the servers whose markers are at the workspace root. Before each request it
sends the server the file as it is on disk, since Bob edits files directly.

Bob runs hooks as separate processes, so they reach the bridge through a
unix socket in `/tmp/bob-lsp-<uid>/`, named after the workspace and Bob's
process id. The PreToolUse hook has the bridge record the file's
diagnostics; the PostToolUse hook asks for the ones that are new. An error
counts as new when no identical error (same severity, source, code and
message) was there before, whatever its line, so errors that an edit only
moved are not reported.

## Limits

- Bob starts MCP servers with only `HOME`, `LOGNAME`, `PATH`, `SHELL`,
  `TERM` and `USER` from its environment, and the language servers inherit
  that. Anything they find through `PATH` works, including an activated
  virtualenv and mise shims. Set other variables a server needs, such as
  `JAVA_HOME`, in its `env`.
- An edit's errors come from the edited file only, not from the files that
  depend on it.
- Diagnostics that a server computes only on save, like rust-analyzer's
  `cargo check` results, may arrive after the report.
- The `lsp` tool reads; it does not rename or apply code actions, so every
  change goes through Bob's own edit tools and approvals.

## Develop

```sh
npm install
npm run all:check  # type check, ultracite (oxlint and oxfmt), tests
npm run fix        # format and fix lint
```

The tests run pyright and vtsls when they are on `PATH`, and skip each
language otherwise.

## License

[MIT](LICENSE)
