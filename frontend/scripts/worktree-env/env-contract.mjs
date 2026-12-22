import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
// parseEnv deixou de ser experimental exatamente em v24.10.0 ("This API is no
// longer experimental", historico de node:util). O piso de engines (>=24.15.0)
// hoje vem do jsdom 31, que exige ^24.15.0; ainda assim, nunca baixar o piso
// para antes de 24.10.0, ou o bootstrap volta a usar uma API instavel.
import { parseEnv } from "node:util";

export const environmentFiles = Object.freeze([".env.local"]);

/**
 * Variavel que sobrescreve o diretorio-fonte canonico (usada pelos testes e por
 * quem mantem os segredos noutro lugar).
 */
export const canonicalEnvironmentHomeVariable = "DATAFRAMEITGUI_ENV_HOME";

/**
 * Diretorio-fonte canonico dos arquivos de ambiente.
 *
 * Fica FORA de qualquer checkout ou worktree de proposito. Worktree e efemera
 * por construcao — `git worktree remove` apaga o diretorio — entao apontar o
 * symlink de uma worktree para outra transforma a remocao de uma em quebra
 * silenciosa da outra.
 *
 * @param {Readonly<Record<string, string | undefined>>} [environment]
 * @returns {string}
 */
export function canonicalEnvironmentDirectory(environment = process.env) {
  const explicit = environment[canonicalEnvironmentHomeVariable];
  if (hasConfiguredEnvironmentValue(explicit)) return resolve(explicit);

  const xdgConfigHome = environment.XDG_CONFIG_HOME;
  const configurationBase = hasConfiguredEnvironmentValue(xdgConfigHome)
    ? resolve(xdgConfigHome)
    : join(homedir(), ".config");

  return join(configurationBase, "dataframeitGUI", "frontend");
}

/** @param {string} path @returns {Record<string, string>} */
export function readEnvironmentFile(path) {
  return parseEnv(readFileSync(path, "utf8"));
}

/** @param {string | undefined} value */
export function hasConfiguredEnvironmentValue(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @param {string} path @returns {string[]} */
export function requiredEnvironmentNamesForFile(path) {
  return Object.keys(readEnvironmentFile(path)).sort();
}
