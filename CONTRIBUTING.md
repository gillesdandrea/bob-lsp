# Contributing

Bug reports, fixes and support for more language servers are welcome. For
a larger change, open an issue first so we can agree on the approach.

By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md).
Report a vulnerability privately, as [SECURITY.md](SECURITY.md) explains.

## Develop

You need macOS or Linux and Node.js 22.18 or later.

```sh
git clone https://github.com/gillesdandrea/bob-lsp
cd bob-lsp
npm install
npm run all:check  # type check, ultracite (oxlint and oxfmt), tests
npm run fix        # format and fix lint
```

The tests run pyright and vtsls when they are on `PATH`, and skip each
language otherwise. Install both to run every test:

```sh
npm install --global pyright @vtsls/language-server
```

To try a change in Bob, build and enable the plugin from your clone, then
restart Bob:

```sh
npm run build
node dist/cli.js enable
```

### Demo

`docs/demo.gif` in the README is rendered from the asciinema recording
`docs/demo.cast` of a Bob Shell session, with
[agg](https://github.com/asciinema/agg):

```sh
agg --idle-time-limit 2 --speed 1.25 --font-size 14 --fps-cap 15 \
  --last-frame-duration 8 docs/demo.cast docs/demo.gif
```

To record a new one, run `asciinema rec --window-size 100x30 -c bob
docs/demo.cast` in a small project, and strip any terminal-specific escape
sequences that carry paths before committing it.

## Pull requests

- Keep a pull request to one change, and say in its description why it is
  needed.
- `npm run all:check` passes. CI runs it on Linux and macOS with Node
  22.18 and 24.
- Add or change tests for the behavior you change.
- Update the README when behavior or configuration changes, and add a line
  under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

## Release

Maintainers release from `main`:

1. Set the new version in `package.json` and `src/version.ts` (a test checks
   they match), move the "Unreleased" entries in `CHANGELOG.md` under the
   new version, and merge that to `main`.
2. Tag that commit and push the tag:

   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```

The tag starts `.github/workflows/publish.yml`, which checks that the tag
matches `package.json`, runs the checks and the build, and stages the
version on npm through trusted publishing, so the repository holds no npm
token. npm's trusted publisher settings for the package name this
repository and that workflow file, and allow staging but not publishing. A
version already on npm is not staged again.

3. Approve the staged version, with 2FA, in the Staged Packages tab on
   npmjs.com, or from your machine:

   ```sh
   npm stage list bob-lsp
   npm stage approve <stage-id>
   ```

4. Create the GitHub release for the tag, with that version's changelog
   entries as its notes:

   ```sh
   gh release create v0.2.0 --verify-tag --title "bob-lsp 0.2.0" --notes "…"
   ```
