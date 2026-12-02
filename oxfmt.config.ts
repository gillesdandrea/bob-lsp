import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  // Prose keeps its author's wrapping; the formatter owns source and config.
  ignorePatterns: [...(ultracite.ignorePatterns ?? []), "**/*.md", "**/*.toml"],
});
