import type {
  ConditionScalar,
  FieldCondition,
  PydanticFieldTarget,
  PydanticSubfieldRule,
  SubfieldDef,
} from "./pydantic-field-schema";

// Sem `zod` de propósito: as telas de codificar e de comparar usam só o que está
// aqui, e importar o schema (`pydantic-field-schema.ts`) poria a biblioteca no
// carregamento inicial delas. De lá, só tipos.
export type {
  ConditionScalar,
  FieldCondition,
  PydanticField,
  PydanticFieldTarget,
  PydanticSubfieldRule,
  SubfieldDef,
} from "./pydantic-field-schema";

// Nome de campo e de subcampo. Exportado porque o nome também entra como
// caminho JSON em queries do PostgREST (value-equivalence-query.ts).
export const PYTHON_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

// Nomes que casam com PYTHON_IDENTIFIER mas não servem para campo nem subcampo.
//
// Palavra reservada do Python: o modelo montado do JSON a aceita, e a recusa vem
// de quando o schema também virava código Python. As palavras-chave leves (`match`, `case`, `type`) servem.
export const PYTHON_KEYWORDS: readonly string[] = Object.freeze([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
  "del", "elif", "else", "except", "finally", "for", "from", "global", "if",
  "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise",
  "return", "try", "while", "with", "yield",
]);
// Membros do `BaseModel` que o Pydantic recusa como nome de campo. Os demais
// atributos dele (`json`, `copy`, `model_fields`...) só geram aviso.
// `backend/tests/test_field_names.py` confere os dois sentidos com o modelo que
// vai ao LLM, pelo arquivo `reserved_field_names.json` (#525).
export const PYDANTIC_RESERVED_NAMES: readonly string[] = Object.freeze([
  "model_config", "model_dump", "model_dump_json", "model_validate",
  "model_validate_json", "model_validate_strings",
]);
const RESERVED_NAMES = new Map<string, PydanticFieldNameIssue>([
  ...PYTHON_KEYWORDS.map((name) => [name, "keyword"] as const),
  ...PYDANTIC_RESERVED_NAMES.map((name) => [name, "pydantic"] as const),
]);

// "private": o Pydantic recusa nome com `_` inicial, o que inclui os dunders.
export type PydanticFieldNameIssue =
  | "invalid"
  | "private"
  | "keyword"
  | "pydantic"
  | null;

export function pydanticFieldNameIssue(name: string): PydanticFieldNameIssue {
  if (!name || !PYTHON_IDENTIFIER.test(name)) return "invalid";
  if (name.startsWith("_")) return "private";
  return RESERVED_NAMES.get(name) ?? null;
}

// Complemento de "nome ..." / "subcampo "x" ..." nas mensagens de validação e
// nos avisos do FieldCard e do SubfieldsEditor ("Chave "x" ...."): sem ponto
// final, que quem monta a frase põe.
export const RESERVED_NAME_REASON = {
  private: 'não pode começar com "_" (o Pydantic não aceita)',
  keyword: "é palavra reservada do Python",
  pydantic: "é reservado pelo Pydantic",
} as const satisfies Record<Exclude<PydanticFieldNameIssue, "invalid" | null>, string>;

// O que é espaço em branco nas bordas de um texto do schema: o `str.strip()` do
// Python, que é como o backend apara `help_text` e `justification_prompt` antes
// de mandá-los ao LLM. O `trim()` do JS discorda dele nos dois sentidos — não
// remove `\x1c`–`\x1f` nem `\x85`, e remove `\ufeff`, que o Python mantém
// (#525). A lista é a de `str.isspace()`, a mesma no Python 3.11 e 3.12.
const PYTHON_WHITESPACE =
  /[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

// Laço em vez de `replace(/^[...]+|[...]+$/)`: a âncora de fim faz a regex
// recomeçar em cada posição de uma sequência de brancos interna.
export function stripLikePython(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && PYTHON_WHITESPACE.test(text[start])) start += 1;
  while (end > start && PYTHON_WHITESPACE.test(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

export function conditionValues(condition: FieldCondition): ConditionScalar[] {
  if ("equals" in condition) return [condition.equals];
  if ("not_equals" in condition) return [condition.not_equals];
  if ("in" in condition) return condition.in;
  if ("not_in" in condition) return condition.not_in;
  return [];
}

// `required`, `target`, `allow_other` e `subfield_rule` sao opcionais: ausente
// significa o default, nao "sem valor". Estes resolvedores sao a unica derivacao
// desses defaults — antes cada consumidor tinha a sua (`?? true`, `?? null`,
// `Boolean(...)`, `!== false`), e as versoes divergiam entre si:
//
//   - `snapshotOf` normalizava `?? null` e `classifyChange` normalizava
//     `?? "all"`, entao um campo legado sem `target` e um recuperado por
//     codigo Pydantic (com `target: "all"` explicito) eram iguais para o
//     versionamento e diferentes para `sameFieldContent` — conflito de merge
//     fabricado, o mesmo sintoma que o `hash` ja causou.
//   - o diff de historico usava `Boolean(...)`, e `Boolean(null)` e `false`
//     enquanto o default de `required` e `true`: marcar um campo como opcional
//     gravava o log mas nao renderizava linha nenhuma.
//
// Aceitam `null` junto de `undefined` porque `schema_change_log` guarda
// payloads gravados com `?? null` antes desta mudanca: o historico antigo tem
// que resolver para o mesmo default que o campo vivo.
export function resolveRequired(value: boolean | null | undefined): boolean {
  return value ?? true;
}

export function resolveTarget(
  value: PydanticFieldTarget | null | undefined,
): PydanticFieldTarget {
  return value ?? "all";
}

/** Se a pergunta aparece para quem codifica. */
export function isHumanField(field: { target?: PydanticFieldTarget | null }): boolean {
  const target = resolveTarget(field.target);
  return target !== "llm_only" && target !== "none";
}

/** Se a pergunta tem coluna no arquivo exportado, com ou sem a opção de preencher com o LLM. */
export function isExportedField(field: { target?: PydanticFieldTarget | null }, fillFromLlm: boolean): boolean {
  return isHumanField(field) || (fillFromLlm && resolveTarget(field.target) === "llm_only");
}

/** Se quem responde (humano ou LLM) recebe a pergunta. */
export function isFieldAskedTo(
  field: { target?: PydanticFieldTarget | null },
  respondentType: string,
): boolean {
  return respondentType === "llm" ? isLlmField(field) : isHumanField(field);
}

function isLlmField(field: { target?: PydanticFieldTarget | null }): boolean {
  const target = resolveTarget(field.target);
  return target !== "human_only" && target !== "none";
}

export function resolveAllowOther(value: boolean | null | undefined): boolean {
  return value ?? false;
}

// `options`: lista vazia e ausente são o mesmo campo. O hash do campo trata a
// vazia como ausente (`if options` do Python), mas `snapshotOf` as distinguia:
// trocar `null` por `[]` num campo de texto ou de data gravava versão nova e
// entrada de histórico sem o campo ter mudado.
export function resolveOptions(
  value: readonly string[] | null | undefined,
): string[] | null {
  return value?.length ? [...value] : null;
}

// `help_text` e `justification_prompt`: vazio e ausente são o mesmo campo: o
// LLM não recebe instrução vazia. Normalizar de dois jeitos deixava o editor
// sujo para sempre com `""` persistido, e o save sem diff não gravava nada (#503).
export function resolveOptionalText(value: string | null | undefined): string | null {
  return value || null;
}

// A quarta, e a que faltava: o `EditFieldDialog` promove `?? "all"` ao salvar,
// enquanto `snapshotOf` normalizava ausente para `null`. Bastava um
// coordenador corrigir a descricao de um campo legado pela aba Comentarios para o
// default virar explicito e o save inteiro ser classificado como MINOR, com
// entrada de auditoria de uma mudanca que ninguem fez.
//
// Quem nao tem subcampos nao tem o que regrar, mas nao precisa de tratamento
// proprio: os dois lados de qualquer comparacao resolvem para "all" e a
// propriedade some do diff sozinha.
export function resolveSubfieldRule(
  value: PydanticSubfieldRule | null | undefined,
): PydanticSubfieldRule {
  return value ?? "all";
}

// Default de subcampo é `false` — o OPOSTO do `required` de campo
// (`resolveRequired`, acima, resolve para `true`). O
// `FieldRenderer` sempre tratou ausente como opcional; o `SubfieldsEditor`
// cria subcampos com `required: true` explícito, então `undefined` só existe
// em dado legado (issue #491).
//
// Diferente dos resolvedores de campo acima, este NÃO aceita `null`:
// `subfieldDefSchema` declara `required` como `z.boolean().optional()`, então
// um `null` vindo do jsonb já falha o parse fail-closed. Aceitá-lo aqui
// resolveria em silêncio um payload que na verdade está corrompido.
export function resolveSubfieldRequired(value: boolean | undefined): boolean {
  return value === true;
}

// Normalizacao canonica do array de subcampos, aplicada dentro de `snapshotOf`
// (schema-utils.ts) e de `subfieldsEqual` (schema-change-diff.ts) — os dois
// pontos que decidem se dois campos sao "o mesmo campo".
//
// Sem ela, `subfields` era a unica propriedade estrutural comparada crua,
// e ha campos gravados com e sem a chave `required`: um subcampo legado
// `{key,label}` e o mesmo com `required: false` explicito serializavam diferente,
// gerando bump minor sem mudanca nenhuma e conflito de merge fabricado em
// `mergeFieldProperties`, que indexa por `snapshotOf`. Mesma classe que
// `hash`, `target` e `subfield_rule` ja causaram — a quarta rodada.
// Spread em vez de projetar `{key,label,required}`: as comparacoes que chamam
// isto rodam sobre payload cru de `schema_change_log`, onde uma propriedade que
// o SubfieldDef ganhe no futuro ja aparece antes de existir aqui. Enumerar as
// chaves conhecidas descartaria essa propriedade em silencio e a mudanca dela
// sumiria do diff — e o teste "futureproof" de schema-change-diff.test.ts
// existe exatamente para barrar isso. So o default implicito e resolvido.
export function normalizeSubfields(
  subfields: SubfieldDef[] | null | undefined,
): SubfieldDef[] | null {
  if (!subfields) return null;
  return subfields.map((sf) => ({
    ...sf,
    required: resolveSubfieldRequired(sf.required),
  }));
}

// Identidade de campo nova. `crypto.randomUUID` so existe em contexto seguro
// (HTTPS/localhost — mesmo motivo do fallback de `makeId` em utils.ts), mas
// aqui o fallback nao pode ser um id com prefixo arbitrario: o contrato
// (`FIELD_ID_PATTERN` do schema e a CHECK constraint em `projects.pydantic_fields`)
// exige UUID, entao o fallback monta um v4 valido com `getRandomValues`, que e
// disponivel tambem em contexto inseguro.
export function generateFieldId(): string {
  const cryptoApi = globalThis.crypto;
  const native = cryptoApi?.randomUUID?.();
  if (native) return native;
  const bytes = new Uint8Array(16);
  if (cryptoApi?.getRandomValues) {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
