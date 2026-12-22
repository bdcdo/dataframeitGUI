// Primitivas puras de versão de schema para a aba Comparar.
//
// Vivem num módulo próprio (sem `server-only`, sem React) para serem
// compartilhadas entre o Server Component da página (compare/page.tsx) e a
// Server Action de sincronização (compare-sync.ts), e para serem testáveis por
// Vitest. Antes, `versionGte`/`parseVersionStr`/`resolveMinVersion` viviam
// inline e não-exportadas em compare/page.tsx, e o predicado de qualificação
// por versão estava duplicado de forma divergente em compare-sync.ts — drift
// que era a causa do assignment de comparação não fechar (ver #168 e o
// princípio anti-drift do CLAUDE.md, mesmo racional do #63 para schema-utils).

// Sentinelas do filtro de versão da aba Comparar. São a FONTE ÚNICA das strings
// mágicas: `resolveMinVersion` casa contra elas, `COMPARE_DEFAULT_VERSION`
// (compare-filters.ts) é definido a partir delas e o `SelectItem` do filtro
// (CompareFilters.tsx) usa-as como `value`. Sem isto, trocar o valor do default
// num lugar (ex.: a constante) deixaria `resolveMinVersion` cair no
// `parseVersionStr → null` e desativar o piso silenciosamente em fila/gatilho/
// fecho, além de o `Select` controlado ficar com `value` sem option (#247).
export const VERSION_FILTER_ALL = "all";
export const VERSION_FILTER_LATEST_MAJOR = "latest_major";

// Default VIVO de versão da aba Comparar — fonte única consumida pelos TRÊS
// pontos que precisam concordar sobre "qual versão a fila reflete por padrão":
//   1. a página (compareDefaultsForMode, via compare/page.tsx);
//   2. o filtro do cliente (CompareFilters.effectiveDefaults, via prop
//      defaultVersion plumbada por page → ComparePage → CompareNav);
//   3. o fecho do parecer (compare-assignment-sync.ts) e o gatilho (auto-comparison.ts),
//      ambos via `defaultMinVersion` abaixo.
// É distinto de DEFAULT_COMPARE_FILTERS.version ("all"), a base para
// callers/testes que NÃO derivam do automation_mode. Vive aqui (e é
// re-exportado por compare-filters.ts) para que `defaultMinVersion` o use sem import
// circular — o VALOR é o sentinela canônico VERSION_FILTER_LATEST_MAJOR (mesma
// string que `resolveMinVersion` casa e que o `SelectItem` do filtro usa), então
// trocar o default não dessincroniza fila/filtro/gatilho/fecho (ver #247, e o
// acoplamento visão==fecho do #217/#218).
export const COMPARE_DEFAULT_VERSION = VERSION_FILTER_LATEST_MAJOR;

export interface SchemaVersion {
  major: number;
  minor: number;
  patch: number;
}

// Campos mínimos de uma resposta necessários para decidir se ela qualifica sob
// um piso de versão. Tanto `CompareResponse` (página) quanto a linha buscada em
// compare-sync.ts satisfazem este shape.
//
// `is_partial` é obrigatório no tipo, mas o tipo não obriga ninguém a pedir a
// coluna: as linhas do PostgREST chegam sem tipo e entram aqui por cast. Antes
// do #678 ela não era pedida em lugar nenhum da comparação, e o resultado foi
// contar rascunho como codificação em 21 dos 194 documentos ativos do
// Zolgensma. Quem segura isso é a regra 2 de `responseQualifiesForVersion`, que
// falha fechada: sem a coluna, nenhuma resposta conta.
export interface VersionedResponse {
  respondent_type: "humano" | "llm";
  is_latest: boolean;
  is_partial: boolean;
  schema_version_major: number | null;
  schema_version_minor: number | null;
  schema_version_patch: number | null;
}

// Compara (a) >= (b) em ordem semver major > minor > patch.
export function versionGte(a: SchemaVersion, b: SchemaVersion): boolean {
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch >= b.patch;
}

export function parseVersionStr(s: string): SchemaVersion | null {
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
  };
}

// O rótulo "X.Y.Z" de uma versão. Fonte única do formato (#503): a fila, o
// filtro, as rodadas, as métricas do LLM e o backfill montam a string daqui.
export function formatVersion(v: SchemaVersion): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

// Versão gravada em três colunas que podem vir nulas (`schema_version_*` de
// responses, `version_*` do schema_change_log), na leitura estrita: só existe
// com as três. É a regra da fila de versões, das métricas do LLM e das
// rodadas. A Comparação e o backfill leem de outro jeito
// (`lenientStoredVersion`), e a versão do PROJETO tem default próprio
// (`projectSchemaVersion`).
export function storedVersion(
  major: number | null | undefined,
  minor: number | null | undefined,
  patch: number | null | undefined,
): SchemaVersion | null {
  if (major == null || minor == null || patch == null) return null;
  return { major, minor, patch };
}

// A mesma versão em três colunas, na leitura tolerante: o major decide se há
// versão, e minor/patch ausentes valem 0. É a regra da Comparação (gate e
// rótulo do card) e do backfill do schema_change_log, que sempre leram assim.
export function lenientStoredVersion(
  major: number | null,
  minor: number | null,
  patch: number | null,
): SchemaVersion | null {
  if (major === null) return null;
  return { major, minor: minor ?? 0, patch: patch ?? 0 };
}

// A versão de uma resposta como a Comparação a lê, no gate de qualificação
// (`responseQualifiesForVersion`), no rótulo do card e em `isFieldStale`.
export function comparisonResponseVersion(
  r: Pick<VersionedResponse, "schema_version_major" | "schema_version_minor" | "schema_version_patch">,
): SchemaVersion | null {
  return lenientStoredVersion(
    r.schema_version_major,
    r.schema_version_minor,
    r.schema_version_patch,
  );
}

// O rótulo do card da Comparação, que segue o gate.
export function comparisonResponseVersionLabel(
  r: Pick<VersionedResponse, "schema_version_major" | "schema_version_minor" | "schema_version_patch">,
): string | null {
  const v = comparisonResponseVersion(r);
  return v ? formatVersion(v) : null;
}

// O rótulo da versão em que uma resposta foi gravada, na leitura estrita, ou
// null sem ela.
export function responseVersionLabel(row: {
  schema_version_major?: number | null;
  schema_version_minor?: number | null;
  schema_version_patch?: number | null;
}): string | null {
  const v = storedVersion(
    row.schema_version_major,
    row.schema_version_minor,
    row.schema_version_patch,
  );
  return v ? formatVersion(v) : null;
}

// Comparador 3-way ascendente para strings "X.Y.Z" (ordem major > minor >
// patch). Strings malformadas (parseVersionStr → null) ordenam como {0,0,0},
// isto é, antes de qualquer versão válida — determinístico, sem lançar.
export function compareVersions(a: string, b: string): number {
  const va = parseVersionStr(a) ?? { major: 0, minor: 0, patch: 0 };
  const vb = parseVersionStr(b) ?? { major: 0, minor: 0, patch: 0 };
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  return va.patch - vb.patch;
}

// Piso de versão para o filtro "última grande versão".
//
// Em projetos major ≥ 1 a fronteira de rodada é o MAJOR corrente
// (`{major,0,0}`). Mas projetos costumam viver inteiros em `0.x`: MINOR é
// bumpado automaticamente a cada save de schema e MAJOR é um gesto manual raro
// do coordenador. Em `0.x` nunca houve quebra MAJOR, então ancorar em
// `{0,0,0}` aceitaria TODAS as minors e o filtro não separaria rodada nenhuma
// (bug: respostas de schemas antigos misturadas com as atuais). Para major 0,
// a fronteira significativa é o MINOR corrente (`{0,minor,0}`); patch é
// cosmético e não invalida respostas, então o piso mantém todos os patches da
// minor corrente.
export function latestMajorAnchor(v: SchemaVersion): SchemaVersion {
  if (v.major === 0) return { major: 0, minor: v.minor, patch: 0 };
  return { major: v.major, minor: 0, patch: 0 };
}

// Resolve o filtro de versão da UI num piso `SchemaVersion` (ou null = sem
// filtro). `filter` é `CompareFiltersValue["version"]`: "all" | "latest_major"
// | "X.Y.Z".
export function resolveMinVersion(
  filter: string,
  projectCurrent: SchemaVersion,
): SchemaVersion | null {
  if (filter === VERSION_FILTER_ALL) return null;
  if (filter === VERSION_FILTER_LATEST_MAJOR)
    return latestMajorAnchor(projectCurrent);
  return parseVersionStr(filter);
}

// Linha de `projects` reduzida ao mínimo para derivar a versão do schema.
export interface ProjectVersionRow {
  schema_version_major?: number | null;
  schema_version_minor?: number | null;
  schema_version_patch?: number | null;
}

// A versão corrente do schema do projeto, com os fallbacks canônicos
// {major 0, minor 1, patch 0}. FONTE ÚNICA dessa derivação: o fallback
// `minor: 1` é load-bearing (`latestMajorAnchor` ancora em {0,minor,0} para
// projetos 0.x), e uma cópia "corrigida" para `minor: 0` num só lugar
// dessincronizaria gatilho, fila e fecho (#247). Cada caller resolve o próprio
// piso: a página a partir da URL (`filters.version`), o fecho e o gatilho por
// `defaultMinVersion`.
export function projectSchemaVersion(project: ProjectVersionRow): SchemaVersion {
  return {
    major: project.schema_version_major ?? 0,
    minor: project.schema_version_minor ?? 1,
    patch: project.schema_version_patch ?? 0,
  };
}

// Piso de versão do estado DEFAULT da fila, resolvido de
// `COMPARE_DEFAULT_VERSION` ("latest_major"). O gatilho (auto-comparison.ts) e
// o fecho (compare-assignment-sync.ts) usam ESTE helper, o que mantém o acoplamento
// gatilho==fila==fecho do #247. A página resolve o piso a partir da URL, que
// pode ser uma lente manual.
export function defaultMinVersion(project: ProjectVersionRow): SchemaVersion | null {
  return resolveMinVersion(COMPARE_DEFAULT_VERSION, projectSchemaVersion(project));
}

// Regra 2 de `responseQualifiesForVersion`, sozinha: a resposta foi entregue,
// e não é rascunho. Exportada para quem aplica a regra da Comparação sem piso
// de versão, como o export (`AssembleInput.includeDrafts`). Falha fechada como
// a regra: `is_partial` ausente, porque o select não pediu a coluna, conta
// como rascunho.
export function isSubmittedResponse(r: Pick<VersionedResponse, "is_partial">): boolean {
  return r.is_partial === false;
}

// Predicado único de qualificação de uma resposta sob um piso de versão.
// Regras, nesta ordem:
//   1. respostas superseded (is_latest=false) ficam de fora — humanas OU LLM.
//      Após o PR #213, uma codificação humana rebaixada (ao promover uma versão
//      mais recente no dedup de documentos, ou após unificação de membros) tem
//      is_latest=false e não deve reaparecer como segundo card / inflar a
//      contagem. Antes a cláusula mantinha humano por engano;
//   2. codificações parciais (is_partial=true) ficam de fora. Para humano,
//      `is_partial` registra o veredito da régua de completude sobre o
//      conjunto gravado, no momento da escrita (`buildSaveWrite` em
//      actions/responses.ts), contra o carimbo per-campo: uma obrigatória
//      criada depois não rebaixa a codificação. É a mesma avaliação que diz ao
//      pesquisador quais perguntas faltam, então contar aqui o que ela
//      reprovou faria a comparação discordar da tela de codificação. Linhas
//      gravadas pelo auto-save, removido no #608, também carregam `true` e
//      seguem de fora. Para LLM significa "cobertura abaixo do limiar", e a
//      CHECK `responses_partial_llm_not_latest` já garante que parcial nunca
//      seja is_latest, logo a regra só pesa para humano. Sem ela, `is_latest`
//      virava proxy de "codificou" (#678). A coluna é NOT NULL, então valor
//      ausente só acontece quando o select não a pediu; a regra trata esse
//      caso como parcial, para que o esquecimento esvazie a comparação em vez
//      de voltar a contar rascunho em silêncio;
//   3. sem filtro de versão (minVersion null = filtro "all"), qualifica;
//   4. com piso, a versão gravada na resposta precisa ser >= ele, e resposta
//      sem versão fica de fora. O hash do texto do código Pydantic não entra:
//      o texto muda sem o schema mudar (#657).
// NÃO inclui os filtros efêmeros de UI (`since`, `respondent`): esses são
// aplicados só na página, não na decisão de conclusão do assignment.
export function responseQualifiesForVersion(
  r: VersionedResponse,
  minVersion: SchemaVersion | null,
): boolean {
  if (!r.is_latest) return false;
  if (!isSubmittedResponse(r)) return false;
  if (!minVersion) return true;
  const version = comparisonResponseVersion(r);
  return version !== null && versionGte(version, minVersion);
}
