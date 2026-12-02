import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  env: core.env,
  extends: [core],
  ignorePatterns: core.ignorePatterns,
  options: { typeAware: true },
  rules: {
    // A bridge wraps node's callback APIs (child processes, sockets, timers)
    // in promises and polls in loops; these rules forbid the idiom rather
    // than a defect.
    "promise/avoid-new": "off",
    "no-await-in-loop": "off",
    "no-promise-executor-return": "off",
    // Key order carries meaning in LSP messages and the server catalog.
    "sort-keys": "off",
    "func-style": "off",
    "max-classes-per-file": "off",
    "class-methods-use-this": "off",
    "unicorn/import-style": "off",
    // Stylistic preferences that read worse here than what they replace.
    "no-nested-ternary": "off",
    "prefer-destructuring": "off",
    "prefer-named-capture-group": "off",
    "no-use-before-define": "off",
    "require-await": "off",
    complexity: "off",
    "typescript/method-signature-style": "off",
    "unicorn/no-await-expression-member": "off",
    "unicorn/consistent-function-scoping": "off",
    "promise/prefer-await-to-then": "off",
    "promise/prefer-await-to-callbacks": "off",
    "no-shadow": "off",
    // The fixer rewrites `() => undefined` to `() => {}` and the checker then
    // flags the empty function; keep the checker quiet on that pair.
    "no-empty-function": "off",
  },
  overrides: [
    {
      // node:test's describe() and it() return promises the runner awaits;
      // tests read JSON-RPC and JSON fixtures whose shape they assert.
      files: ["test/**"],
      rules: {
        "typescript/no-floating-promises": "off",
        "typescript/no-unsafe-type-assertion": "off",
      },
    },
  ],
});
