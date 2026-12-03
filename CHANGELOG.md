# Changelog

The notable changes in each release. bob-lsp follows
[semantic versioning](https://semver.org/).

## Unreleased

## 0.1.2 - 2026-12-03

- Fixed: with a server that publishes diagnostics without versions, an edit
  could report nothing after waiting the full `diagnostics.timeoutMs`, when
  the server had started too late for the baseline taken before the edit.

## 0.1.1 - 2026-12-03

Documentation only; the code is unchanged.

- The README has a demo, badges and an Uninstall section, and links to the
  new contributing guide, security policy and changelog.

## 0.1.0 - 2026-12-02

The first release.

- An `lsp` tool for Bob, read-only, with `goToDefinition`,
  `goToImplementation`, `findReferences`, `hover`, `documentSymbol`,
  `findSymbol`, `workspaceSymbol`, `incomingCalls`, `outgoingCalls` and
  `diagnostics`.
- After each edit, the errors that edit introduced in the edited file.
- At session start, the languages served in the folder and the language
  servers missing for them.
- Built-in servers: pyright, vtsls, rust-analyzer, gopls, jdtls, clangd,
  sourcekit-lsp, bash-language-server, lua-language-server and ruby-lsp.
- The `enable`, `disable`, `status` and `install` commands.
- Does nothing in Bob IDE, which has its own code intelligence.
