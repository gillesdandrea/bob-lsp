import { spawnSync } from "node:child_process";

import type { InstallRecipes, ServerDef } from "./catalog.ts";
import { which } from "./paths.ts";

/** Installers in the order bob-lsp prefers them. */
export const INSTALLERS = [
  "mise",
  "npm",
  "brew",
  "rustup",
  "go",
  "cargo",
  "uv",
  "gem",
] as const;

type Installer = (typeof INSTALLERS)[number] & keyof InstallRecipes;

type Command = [string, ...string[]];

function argv(installer: Installer, spec: string): Command {
  switch (installer) {
    case "mise": {
      return ["mise", "use", "--global", spec];
    }
    case "npm": {
      return ["npm", "install", "--global", spec];
    }
    case "brew": {
      return ["brew", "install", spec];
    }
    case "rustup": {
      return ["rustup", "component", "add", spec];
    }
    case "go": {
      return ["go", "install", spec];
    }
    case "cargo": {
      return ["cargo", "install", "--locked", spec];
    }
    case "uv": {
      return ["uv", "tool", "install", spec];
    }
    case "gem": {
      return ["gem", "install", spec];
    }
    default: {
      throw new Error(`unknown installer ${installer as string}`);
    }
  }
}

/** The command that installs `def` with the first of its installers found on PATH. */
export function installCommand(def: ServerDef): Command | undefined {
  for (const installer of INSTALLERS) {
    const spec = def.install[installer];
    if (spec !== undefined && which(installer) !== undefined) {
      return argv(installer, spec);
    }
  }
  return undefined;
}

export function isInstalled(def: ServerDef): boolean {
  return which(def.command) !== undefined;
}

/** What to tell someone who lacks `def`: the bob-lsp command and what it runs, or the manual steps. */
export function installAdvice(def: ServerDef): string {
  const command = installCommand(def);
  if (command !== undefined) {
    return `\`bob-lsp install ${def.id}\` (runs \`${command.join(" ")}\`)`;
  }
  const recipes = INSTALLERS.flatMap((installer) => {
    const spec = def.install[installer];
    return spec === undefined ? [] : [argv(installer, spec).join(" ")];
  }).join(", or ");
  return (
    def.hint ??
    (recipes === ""
      ? `install ${def.command} and put it on PATH`
      : `install it with ${recipes}`)
  );
}

export interface InstallOutcome {
  def: ServerDef;
  status: "present" | "installed" | "failed" | "manual" | "planned";
  detail?: string;
}

/** Installs the missing servers among `defs`, one at a time, showing each installer's output. */
export function installServers(
  defs: ServerDef[],
  { dryRun = false, quiet = false }: { dryRun?: boolean; quiet?: boolean } = {}
): InstallOutcome[] {
  const outcomes: InstallOutcome[] = [];
  for (const def of defs) {
    if (isInstalled(def)) {
      outcomes.push({ def, status: "present" });
      continue;
    }
    const command = installCommand(def);
    if (command === undefined) {
      outcomes.push({ def, status: "manual", detail: installAdvice(def) });
      continue;
    }
    if (dryRun) {
      outcomes.push({ def, status: "planned", detail: command.join(" ") });
      continue;
    }
    if (!quiet) {
      process.stderr.write(
        `bob-lsp: installing ${def.id}: ${command.join(" ")}\n`
      );
    }
    const [program, ...args] = command;
    const result = spawnSync(program, args, {
      stdio: quiet ? "ignore" : "inherit",
    });
    if (result.status !== 0) {
      outcomes.push({
        def,
        status: "failed",
        detail: `${command.join(" ")} exited with ${result.status ?? result.signal}`,
      });
      continue;
    }
    outcomes.push({
      def,
      status: "installed",
      detail: isInstalled(def)
        ? undefined
        : `${def.command} is not on this shell's PATH yet; open a new shell`,
    });
  }
  return outcomes;
}
