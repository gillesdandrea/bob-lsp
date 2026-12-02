/** How to install a language server, by installer. bob-lsp uses the first one found on PATH, in INSTALLERS order. */
export interface InstallRecipes {
  mise?: string;
  npm?: string;
  brew?: string;
  rustup?: string;
  go?: string;
  cargo?: string;
  uv?: string;
  gem?: string;
}

/**
 * A language server. The fields Claude Code's `.lsp.json` uses (command, args, env,
 * extensionToLanguage, initializationOptions, settings) keep their meaning, so an entry
 * from a Claude Code LSP plugin can be pasted into the user config.
 */
export interface ServerDef {
  id: string;
  /** Languages it serves, for messages: "Python", "TypeScript/JavaScript". */
  label: string;
  enabled: boolean;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** ".py" → "python": the files it serves and the LSP languageId of each. */
  extensionToLanguage: Record<string, string>;
  /** Files or directories that mark a project root, searched upwards from the file. */
  rootMarkers: string[];
  /** Markers that rule the server out for a root, such as deno.json for TypeScript. */
  excludeMarkers: string[];
  /** With no marker found: serve the file from the workspace root, or not at all. */
  fallback: "workspace" | "none";
  initializationOptions?: unknown;
  /** Answers to the server's workspace/configuration requests, by section. */
  settings?: Record<string, unknown>;
  install: InstallRecipes;
  /**
   * False for a server that publishes nothing for a clean file (vtsls): after
   * an edit, bob-lsp then takes a short silence as "no errors" instead of
   * waiting out the whole diagnostics timeout.
   */
  publishesWhenClean: boolean;
  /** Manual install steps, when no recipe applies. */
  hint?: string;
}

const TS_LANGS = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascriptreact",
  ".mjs": "javascript",
  ".cjs": "javascript",
};

const CPP_LANGS = {
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hh": "cpp",
  ".hpp": "cpp",
  ".hxx": "cpp",
  ".m": "objective-c",
  ".mm": "objective-cpp",
};

type Defaulted = "excludeMarkers" | "fallback" | "publishesWhenClean";

type CatalogEntry = Omit<ServerDef, "enabled" | Defaulted> &
  Partial<Pick<ServerDef, Defaulted>>;

const ENTRIES: CatalogEntry[] = [
  {
    id: "pyright",
    label: "Python",
    command: "pyright-langserver",
    args: ["--stdio"],
    extensionToLanguage: { ".py": "python", ".pyi": "python" },
    rootMarkers: [
      "pyproject.toml",
      "pyrightconfig.json",
      "setup.py",
      "setup.cfg",
      "requirements.txt",
      "Pipfile",
    ],
    install: {
      mise: "npm:pyright",
      npm: "pyright",
      uv: "pyright",
      brew: "pyright",
    },
  },
  {
    id: "vtsls",
    label: "TypeScript/JavaScript",
    publishesWhenClean: false,
    command: "vtsls",
    args: ["--stdio"],
    extensionToLanguage: TS_LANGS,
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
    excludeMarkers: ["deno.json", "deno.jsonc"],
    install: {
      mise: "npm:@vtsls/language-server",
      npm: "@vtsls/language-server",
    },
  },
  {
    id: "rust-analyzer",
    label: "Rust",
    command: "rust-analyzer",
    args: [],
    extensionToLanguage: { ".rs": "rust" },
    rootMarkers: ["Cargo.toml"],
    install: { rustup: "rust-analyzer", brew: "rust-analyzer" },
  },
  {
    id: "gopls",
    label: "Go",
    command: "gopls",
    args: [],
    extensionToLanguage: { ".go": "go" },
    rootMarkers: ["go.work", "go.mod"],
    install: {
      mise: "go:golang.org/x/tools/gopls",
      go: "golang.org/x/tools/gopls@latest",
      brew: "gopls",
    },
  },
  {
    id: "jdtls",
    label: "Java",
    command: "jdtls",
    args: [],
    extensionToLanguage: { ".java": "java" },
    rootMarkers: [
      "pom.xml",
      "build.gradle",
      "build.gradle.kts",
      "settings.gradle",
      "settings.gradle.kts",
      ".project",
    ],
    fallback: "none",
    install: { brew: "jdtls" },
  },
  {
    id: "clangd",
    label: "C/C++/Objective-C",
    command: "clangd",
    args: [],
    extensionToLanguage: CPP_LANGS,
    rootMarkers: [
      "compile_commands.json",
      "compile_flags.txt",
      ".clangd",
      "CMakeLists.txt",
      "meson.build",
      "Makefile",
    ],
    install: { brew: "llvm" },
    hint: "On macOS, `xcode-select --install` provides clangd. With Homebrew's llvm, put $(brew --prefix llvm)/bin on PATH.",
  },
  {
    id: "sourcekit-lsp",
    label: "Swift",
    command: "sourcekit-lsp",
    args: [],
    extensionToLanguage: { ".swift": "swift" },
    rootMarkers: ["Package.swift"],
    install: {},
    hint: "sourcekit-lsp comes with Xcode and with the Swift toolchain (https://swift.org/install).",
  },
  {
    id: "bash-language-server",
    label: "Shell",
    command: "bash-language-server",
    args: ["start"],
    extensionToLanguage: { ".sh": "shellscript", ".bash": "shellscript" },
    rootMarkers: [],
    install: {
      mise: "npm:bash-language-server",
      npm: "bash-language-server",
      brew: "bash-language-server",
    },
  },
  {
    id: "lua-language-server",
    label: "Lua",
    command: "lua-language-server",
    args: [],
    extensionToLanguage: { ".lua": "lua" },
    rootMarkers: [
      ".luarc.json",
      ".luarc.jsonc",
      ".stylua.toml",
      "stylua.toml",
      "selene.toml",
    ],
    install: { mise: "lua-language-server", brew: "lua-language-server" },
  },
  {
    id: "ruby-lsp",
    label: "Ruby",
    command: "ruby-lsp",
    args: [],
    extensionToLanguage: { ".rb": "ruby" },
    rootMarkers: ["Gemfile"],
    install: { gem: "ruby-lsp" },
  },
];

/** The built-in servers, in priority order: for an extension served twice, the first one answers navigation requests. */
export const CATALOG: ServerDef[] = ENTRIES.map((entry) => ({
  enabled: true,
  excludeMarkers: [],
  fallback: "workspace",
  publishesWhenClean: true,
  ...entry,
}));
