# Security policy

## Reporting a vulnerability

Report a vulnerability privately through
[GitHub's private vulnerability reporting](https://github.com/gillesdandrea/bob-lsp/security/advisories/new),
not in a public issue.

Include the bob-lsp version, the Bob Shell version, and the steps that show
the problem.

## Supported versions

Fixes go into the latest release only.

## Scope

bob-lsp runs language servers and package installers on your machine, so
these are in scope:

- A repository's `.bob/lsp-servers.json` that makes bob-lsp run a program
  the repository chose. bob-lsp refuses such a file.
- Another local user reaching the bridge's socket in `/tmp/bob-lsp-<uid>/`.
- The `lsp` tool changing a file: it only reads.

A language server's own vulnerabilities belong to that server's project.
