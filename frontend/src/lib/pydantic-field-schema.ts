import { z } from "./zod";
import {
  conditionValues,
  pydanticFieldNameIssue,
  RESERVED_NAME_REASON,
  stripLikePython,
} from "./pydantic-field";

const conditionScalarSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
]);

const subfieldDefSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
  required: z.boolean().optional(),
});

const fieldConditionSchema = z.union([
  z.strictObject({ field: z.string(), equals: conditionScalarSchema }),
  z.strictObject({ field: z.string(), not_equals: conditionScalarSchema }),
  z.strictObject({ field: z.string(), in: z.array(conditionScalarSchema) }),
  z.strictObject({ field: z.string(), not_in: z.array(conditionScalarSchema) }),
  z.strictObject({ field: z.string(), exists: z.boolean() }),
]);

const pydanticFieldTypeSchema = z.enum([
  "single",
  "multi",
  "text",
  "date",
]);

const pydanticFieldTargetSchema = z.enum([
  "all",
  "llm_only",
  "human_only",
  "none",
]);

const pydanticSubfieldRuleSchema = z.enum(["all", "at_least_one"]);

// Forma canonica do `id`: hifens e minusculas, sem exigir versao nem variante.
// E a mesma regex da CHECK projects_pydantic_fields_shape. `z.uuid()` divergia
// dela nos dois sentidos (aceitava caixa alta e recusava UUID fora do padrao
// RFC), e um id valido para o banco deixava o editor sem abrir.
export const FIELD_ID_PATTERN = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// Este schema e a fonte runtime e estatica unica de PydanticField.
// `strictObject` faz a recuperacao de rascunhos falhar fechada quando surgir
// uma propriedade que ainda nao tenha contrato explicito.
//
// `id` e a identidade do campo (chave de merge, React key, unicidade do
// rascunho); `name` e conteudo editavel e identidade de auditoria
// (`diffFields`/`schema_change_log` seguem chaveando por nome). Separar os dois
// e o que permite nome duplicado transitorio no editor sem quebrar o merge —
// ver issue #473. Exportado para o schema de draft legado (v4) derivar a
// variante sem `id` via `.omit()` em vez de duplicar o shape.
export const pydanticFieldSchema = z.strictObject({
  id: z.string().regex(FIELD_ID_PATTERN),
  name: z.string(),
  type: pydanticFieldTypeSchema,
  options: z.array(z.string()).nullable(),
  description: z.string(),
  help_text: z.string().optional(),
  target: pydanticFieldTargetSchema.optional(),
  required: z.boolean().optional(),
  hash: z.string().optional(),
  // Contador de revisões da pergunta por mudança de instrução ("Muda como
  // responder"). Ausente é "nenhuma revisão", e não um default: o hash só o
  // inclui quando presente, para que nenhum hash existente mude. Ver
  // `computeFieldHash` em schema-utils.ts.
  question_revision: z.number().int().min(1).optional(),
  subfields: z.array(subfieldDefSchema).optional(),
  subfield_rule: pydanticSubfieldRuleSchema.optional(),
  allow_other: z.boolean().optional(),
  condition: fieldConditionSchema.optional(),
  justification_prompt: z.string().optional(),
});

// A checagem de nome duplicado só lê `name`, então tipar por essa propriedade
// (e não por `PydanticField`) deixa o mesmo refinamento servir ao contrato
// atual e ao shape v4 do envelope de rascunho, que não tem `id`. Sem isso, o
// schema-draft mantinha uma cópia literal desta função — e cópia de regra de
// validação é exatamente o que desanda em silêncio quando a mensagem ou o path
// mudam de um lado só.
type FieldsRefinement<T> = (fields: T[], context: z.RefinementCtx) => void;

// Rótulo do campo nas mensagens de validação: a posição sozinha ("Campo 2")
// obrigava a contar cards, e a aba Schema e o `EditFieldDialog` não numeram os
// campos. O nome acompanha a posição quando existe (#502).
function fieldLabel(index: number, name: unknown): string {
  const position = `Campo ${index + 1}`;
  return typeof name === "string" && name ? `${position} ("${name}")` : position;
}

export const refineUniqueNames: FieldsRefinement<{ name: string }> = (
  fields,
  context,
) => {
  const names = new Set<string>();
  for (let index = 0; index < fields.length; index += 1) {
    const name = fields[index].name;
    if (names.has(name)) {
      context.addIssue({
        code: "custom",
        path: [index, "name"],
        message: `${fieldLabel(index, name)}: nome duplicado`,
      });
    }
    names.add(name);
  }
};

const refineUniqueIds: FieldsRefinement<z.infer<typeof pydanticFieldSchema>> = (
  fields,
  context,
) => {
  const ids = new Set<string>();
  for (let index = 0; index < fields.length; index += 1) {
    const id = fields[index].id;
    if (ids.has(id)) {
      context.addIssue({
        code: "custom",
        path: [index, "id"],
        message: `${fieldLabel(index, fields[index].name)}: id "${id}" duplicado`,
      });
    }
    ids.add(id);
  }
};

// Fronteira do estado EDITAVEL (GUI e rascunho local): ids unicos sao
// invariante dura — sao a identidade que o merge e as React keys usam — mas
// nome duplicado e estado transitorio legitimo (renomear q2 -> q10 passa por
// "q1" quando q1 existe). A duplicata de nome so e barrada na fronteira de
// save (`saveablePydanticFieldsSchema`) e na de persistencia.
export const editablePydanticFieldsSchema = z
  .array(pydanticFieldSchema)
  .superRefine(refineUniqueIds);

// Fronteira do estado PERSISTIDO (`projects.pydantic_fields`, snapshot base do
// rascunho, retorno do recover): alem de ids unicos, nomes unicos — o banco
// nunca guarda duplicata.
export const pydanticFieldsSchema =
  editablePydanticFieldsSchema.superRefine(refineUniqueNames);

export type ConditionScalar = z.infer<typeof conditionScalarSchema>;
export type FieldCondition = z.infer<typeof fieldConditionSchema>;
export type PydanticField = z.infer<typeof pydanticFieldSchema>;
export type PydanticFieldTarget = z.infer<typeof pydanticFieldTargetSchema>;
export type PydanticSubfieldRule = z.infer<typeof pydanticSubfieldRuleSchema>;
export type SubfieldDef = z.infer<typeof subfieldDefSchema>;

export const PYDANTIC_FIELD_PROPERTY_KEYS = Object.freeze(
  Object.keys(pydanticFieldSchema.shape).sort(),
);

type AddFieldIssue = (message: string, path?: PropertyKey[]) => void;

function validateFieldIdentity(
  field: PydanticField,
  label: string,
  issue: AddFieldIssue,
): void {
  const nameIssue = pydanticFieldNameIssue(field.name);
  if (nameIssue === "invalid") {
    issue(
      `${label}: nome inválido (use letras minúsculas, números e _)`,
      ["name"],
    );
  } else if (nameIssue) {
    issue(`${label}: nome ${RESERVED_NAME_REASON[nameIssue]}`, ["name"]);
  }
  if (!stripLikePython(field.description)) {
    issue(`${label}: descrição não pode ser vazia`, ["description"]);
  }
}

function validateSubfields(
  field: PydanticField,
  label: string,
  issue: AddFieldIssue,
): void {
  const keys = new Set<string>();
  field.subfields?.forEach((subfield, index) => {
    const path = ["subfields", index, "key"];
    const keyIssue = pydanticFieldNameIssue(subfield.key);
    if (keyIssue === "invalid") {
      issue(
        `${label}: subcampo ${index + 1} tem chave inválida "${subfield.key}"`,
        path,
      );
    } else if (keyIssue) {
      issue(
        `${label}: subcampo "${subfield.key}" ${RESERVED_NAME_REASON[keyIssue]}`,
        path,
      );
    }
    if (keys.has(subfield.key)) {
      issue(`${label}: subcampo "${subfield.key}" duplicado`, path);
    }
    keys.add(subfield.key);
    if (!stripLikePython(subfield.label)) {
      issue(
        `${label}: subcampo ${index + 1} tem label vazio`,
        ["subfields", index, "label"],
      );
    }
  });
}

function validateOptions(
  field: PydanticField,
  label: string,
  issue: AddFieldIssue,
): void {
  const isChoice = field.type === "single" || field.type === "multi";
  if (isChoice && !field.options?.length) {
    issue(`${label}: campo de escolha precisa de pelo menos uma opção`, ["options"]);
  }
  // Repetida é barrada porque `Literal["x", "x"]` vira `Literal["x"]` no
  // Python e a opção some na recuperação; a comparação é depois de aparar,
  // porque "x" e "x " são a mesma opção para quem lê a tela (#525).
  const seen = new Set<string>();
  field.options?.forEach((option, index) => {
    const text = stripLikePython(option);
    if (!text) {
      issue(`${label}: opção ${index + 1} está vazia`, ["options", index]);
    } else if (seen.has(text)) {
      issue(`${label}: opção "${text}" duplicada`, ["options", index]);
    }
    seen.add(text);
  });
}

// `help_text` e `justification_prompt` chegam ao LLM aparados
// (`stripLikePython`), e é aparados que ficam gravados. O editor os apara ao sair do campo; a
// validação barra o que chega ao save sem passar por ele, em vez de reescrever
// o texto: validar nunca reescreve o que a tela mostra (#525).
const TRIMMED_TEXTS = [
  ["help_text", "das instruções"],
  ["justification_prompt", "do prompt de justificativa"],
] as const;

function validateTrimmedTexts(
  field: PydanticField,
  label: string,
  issue: AddFieldIssue,
): void {
  for (const [key, of] of TRIMMED_TEXTS) {
    const text = field[key];
    if (text === undefined) continue;
    const stripped = stripLikePython(text);
    if (!stripped) {
      issue(`${label}: texto ${of} está em branco`, [key]);
    } else if (stripped !== text) {
      issue(`${label}: espaço em branco no início ou no fim ${of}`, [key]);
    }
  }
}

// Texto que o banco não grava: `pydantic_fields` é `jsonb`, que recusa
// `\u0000` e surrogate isolado.
// Sem esta regra o save passava na validação e falhava na RPC (#525).
function isStorableText(text: string): boolean {
  return !text.includes("\0") && text.isWellFormed();
}

// Varre todas as strings do campo, e não uma lista de propriedades: o limite
// é do documento jsonb inteiro, então vale também para valores de `condition`
// e para propriedade de texto que entrar depois.
function validateStorableTexts(
  value: unknown,
  path: PropertyKey[],
  label: string,
  issue: AddFieldIssue,
): void {
  if (typeof value === "string") {
    if (!isStorableText(value)) {
      issue(
        `${label}: texto com caractere inválido (nulo ou surrogate isolado)`,
        path,
      );
    }
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const childKey = Array.isArray(value) ? Number(key) : key;
      validateStorableTexts(child, [...path, childKey], label, issue);
    }
  }
}

function conditionTrigger(
  field: PydanticField,
  earlierFields: ReadonlyMap<string, PydanticField>,
  label: string,
  issue: AddFieldIssue,
): PydanticField | null {
  const trigger = field.condition?.field;
  if (!trigger) {
    issue(`${label}: condição sem campo gatilho`, ["condition", "field"]);
    return null;
  }
  if (trigger === field.name) {
    issue(`${label}: condição não pode referenciar o próprio campo`, ["condition", "field"]);
    return null;
  }
  const triggerField = earlierFields.get(trigger);
  if (!triggerField) {
    issue(
      `${label}: campo gatilho "${trigger}" inexistente ou posterior ao campo condicional`,
      ["condition", "field"],
    );
    return null;
  }
  return triggerField;
}

function validateConditionValues(
  condition: FieldCondition,
  trigger: PydanticField,
  label: string,
  issue: AddFieldIssue,
): void {
  const values = conditionValues(condition);
  if (("in" in condition || "not_in" in condition) && values.length === 0) {
    issue(`${label}: lista de valores da condição vazia`, ["condition"]);
  }
  if (!trigger.options) return;
  const options = new Set(trigger.options);
  for (const value of values) {
    if (typeof value === "string" && !options.has(value)) {
      issue(
        `${label}: valor "${value}" não está nas opções de "${condition.field}"`,
        ["condition"],
      );
    }
  }
}

function validateCondition(
  field: PydanticField,
  earlierFields: ReadonlyMap<string, PydanticField>,
  label: string,
  issue: AddFieldIssue,
): void {
  const condition = field.condition;
  if (!condition) return;
  const trigger = conditionTrigger(field, earlierFields, label, issue);
  if (trigger) validateConditionValues(condition, trigger, label, issue);
}

const saveablePydanticFieldsSchema = pydanticFieldsSchema.superRefine(
  (fields, context) => {
    if (fields.length === 0) {
      context.addIssue({ code: "custom", message: "Adicione pelo menos um campo." });
      return;
    }

    const fieldByName = new Map<string, PydanticField>();
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      const label = fieldLabel(index, field.name);
      const issue = (message: string, path: PropertyKey[] = []) =>
        context.addIssue({ code: "custom", path: [index, ...path], message });

      validateFieldIdentity(field, label, issue);
      validateSubfields(field, label, issue);
      validateOptions(field, label, issue);
      validateTrimmedTexts(field, label, issue);
      validateStorableTexts(field, [], label, issue);
      validateCondition(field, fieldByName, label, issue);
      if (!fieldByName.has(field.name)) fieldByName.set(field.name, field);
    }
  },
);

export function parsePydanticFields(value: unknown): PydanticField[] | null {
  const result = pydanticFieldsSchema.safeParse(value);
  return result.success ? result.data : null;
}

// As regras de negócio (superRefine acima) já nascem em pt-BR e nomeadas
// ("Campo N ("nome"): ..."). As estruturais vêm com o texto padrão do Zod, em
// inglês, e por isso viram "Campo N ("nome"): formato inválido em
// <propriedade>" — ainda apontam o culpado (#502). O nome sai do valor bruto,
// porque o campo malformado não chega a ser parseado.
function describeFieldIssue(issue: z.core.$ZodIssue, value: unknown): string {
  if (issue.code === "custom") return issue.message;
  const [index, ...property] = issue.path;
  if (typeof index !== "number") return "Formato de schema inválido";
  const raw = Array.isArray(value) ? (value[index] as { name?: unknown } | null) : null;
  const label = fieldLabel(index, raw?.name);
  const where =
    issue.code === "unrecognized_keys"
      ? issue.keys.join(", ")
      : property.map(String).join(".");
  return where ? `${label}: formato inválido em ${where}` : `${label}: formato inválido`;
}

type SaveablePydanticFields =
  | { fields: PydanticField[]; errors: [] }
  | { fields: null; errors: string[] };

export function parseSaveablePydanticFields(
  value: unknown,
): SaveablePydanticFields {
  const result = saveablePydanticFieldsSchema.safeParse(value);
  return result.success
    ? { fields: result.data, errors: [] }
    : { fields: null, errors: result.error.issues.map((issue) => describeFieldIssue(issue, value)) };
}

export function validatePydanticFields(fields: PydanticField[]): string[] {
  return parseSaveablePydanticFields(fields).errors;
}
