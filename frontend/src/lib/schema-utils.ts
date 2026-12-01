import type {
  ConditionScalar,
  FieldCondition,
  PydanticField,
  SubfieldDef,
} from "@/lib/types";
import {
  normalizeSubfields,
  resolveAllowOther,
  resolveOptionalText,
  resolveOptions,
  resolveRequired,
  resolveSubfieldRequired,
  resolveSubfieldRule,
  resolveTarget,
  stripLikePython,
} from "@/lib/pydantic-field";

// ---------- Geração de código Pydantic (pure, client-safe) ----------

// O NUL é o único controle que o Python não aceita cru dentro de um literal
// ("source code string cannot contain null bytes"); os demais, inclusive
// `\x1c`–`\x1f` e `\x85`, compilam e voltam iguais. Escapar só ele deixa o
// texto — e o `pydantic_hash` — byte-idêntico para quem não o usa (#525).
function escapeString(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\0/g, "\\x00");
}

function subfieldClassName(fieldName: string): string {
  return `_${fieldName}_fields`;
}

function baseAnnotation(field: PydanticField): string {
  // Lista vazia é ausente, como em `snapshotOf`: os dois não podem divergir
  // sobre o que é "o mesmo campo". (Campo de escolha sem opção não passa na
  // validação do save.)
  const options = resolveOptions(field.options);
  if (field.type === "single" && options) {
    return `Literal[${options.map((o) => `"${escapeString(o)}"`).join(", ")}]`;
  }
  if (field.type === "multi" && options) {
    return `list[Literal[${options.map((o) => `"${escapeString(o)}"`).join(", ")}]]`;
  }
  if (field.subfields && field.subfields.length > 0) {
    return subfieldClassName(field.name);
  }
  return "str";
}

function fieldAnnotation(field: PydanticField): string {
  const base = baseAnnotation(field);
  if (field.condition) return `Optional[${base}]`;
  return base;
}

function pythonScalar(value: ConditionScalar): string {
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "None";
  return `"${escapeString(value)}"`;
}

function pythonScalarList(values: ConditionScalar[]): string {
  return `[${values.map(pythonScalar).join(", ")}]`;
}

function conditionToPython(condition: FieldCondition): string {
  const parts: string[] = [`"field": "${escapeString(condition.field)}"`];
  if ("equals" in condition) {
    parts.push(`"equals": ${pythonScalar(condition.equals)}`);
  } else if ("not_equals" in condition) {
    parts.push(`"not_equals": ${pythonScalar(condition.not_equals)}`);
  } else if ("in" in condition) {
    parts.push(`"in": ${pythonScalarList(condition.in)}`);
  } else if ("not_in" in condition) {
    parts.push(`"not_in": ${pythonScalarList(condition.not_in)}`);
  } else if ("exists" in condition) {
    parts.push(`"exists": ${condition.exists ? "True" : "False"}`);
  }
  return `{${parts.join(", ")}}`;
}

function fieldExtra(field: PydanticField): string {
  const extras: string[] = [];
  // `id` nao tem default e e identidade, nao conteudo: e emitido sempre, para
  // que o round-trip UI -> pydantic_code -> compile_pydantic -> UI preserve a
  // identidade do campo (regra do CLAUDE.md: pydantic_code e fonte de verdade
  // reconstruivel). O texto do codigo de todo projeto muda no proximo save —
  // aceitavel porque save ja muda `pydantic_hash`; o que nao pode acontecer e
  // reescrever codigo/hash historicos em massa fora de um save (ver
  // 20260505000001_revive_orphan_llm_responses.sql), e o backfill da #473 nao
  // os toca.
  extras.push(`"id": "${escapeString(field.id)}"`);
  if (resolveTarget(field.target) !== "all") {
    extras.push(`"target": "${field.target}"`);
  }
  // Só o caso não-default entra, como em `target` e `allowOther`. Emitir
  // `"required": True` mudaria o texto do código de TODO projeto, e
  // `pydantic_hash` é sha256 do texto: no save seguinte, as respostas LLM
  // legadas — as sem `answer_field_hashes` e sem semver gravado, cujo único
  // vínculo com o schema é esse hash — sairiam da fila de Comparação. É o
  // estrago que a 20260505000001_revive_orphan_llm_responses.sql conserta.
  // Omitindo no default, o texto fica byte-idêntico para quem não usa campo
  // opcional, e o blast radius se limita a quem já perdia a propriedade aqui.
  if (!resolveRequired(field.required)) {
    extras.push(`"required": False`);
  }
  if (field.type === "date") {
    extras.push(`"field_type": "date"`);
  }
  // Em data (sentinelas como "Não identificável") e em texto (respostas
  // padronizadas) a anotação é `str`, e não Literal: as opções só chegam ao
  // código por aqui. Entram no hash do campo, então sem elas o código não
  // reconstrói o campo (#747). Só a lista não vazia sai, e o texto fica
  // byte-idêntico para quem não as usa.
  const extraOptions =
    field.type === "date" || field.type === "text" ? resolveOptions(field.options) : null;
  if (extraOptions) {
    const opts = extraOptions.map((o) => `"${escapeString(o)}"`).join(", ");
    extras.push(`"options": [${opts}]`);
  }
  if ((field.type === "single" || field.type === "multi") && resolveAllowOther(field.allow_other)) {
    extras.push(`"allowOther": True`);
  }
  // A guarda de subcampos fica aqui, e não no resolvedor: quem decide se a chave
  // existe no código é `_assemble_field_dict` (`if subfields:`), e é com ele que
  // este emissor tem que concordar para o round-trip fechar.
  if (
    field.subfields?.length &&
    resolveSubfieldRule(field.subfield_rule) === "at_least_one"
  ) {
    extras.push(`"subfield_rule": "at_least_one"`);
  }
  extras.push(...trailingExtras(field));
  if (extras.length === 0) return "";
  return `, json_schema_extra={${extras.join(", ")}}`;
}

// As chaves que fecham o `json_schema_extra`, na ordem em que sempre saíram: a
// ordem é parte do texto de que o `pydantic_hash` deriva. Separadas de
// `fieldExtra` só para manter a complexidade dele sob o limiar do fallow.
function trailingExtras(field: PydanticField): string[] {
  const extras: string[] = [];
  const helpText = stripLikePython(field.help_text ?? "");
  if (helpText) {
    extras.push(`"help_text": "${escapeString(helpText)}"`);
  }
  // `visible_if`, e não `condition`: a biblioteca dataframeit usa `condition`
  // em `json_schema_extra` com outro sentido e recusa o modelo que a traz. Ver
  // VISIBILITY_KEY em backend/services/pydantic_compiler.py.
  if (field.condition) {
    extras.push(`"visible_if": ${conditionToPython(field.condition)}`);
  }
  const justificationPrompt = stripLikePython(field.justification_prompt ?? "");
  if (justificationPrompt) {
    extras.push(`"justification_prompt": "${escapeString(justificationPrompt)}"`);
  }
  // Por último e só quando existe, pelo mesmo motivo de `required`: o texto do
  // código fica byte-idêntico para campo sem revisão. Sem a chave aqui,
  // `compile_pydantic` (recuperação de campos) recalcularia o hash sem o
  // contador e devolveria o hash anterior à revisão.
  if (field.question_revision) {
    extras.push(`"question_revision": ${field.question_revision}`);
  }
  return extras;
}

export function generatePydanticCode(
  fields: PydanticField[],
  modelName = "Analysis"
): string {
  const lines = [
    "from pydantic import BaseModel, Field",
    "from typing import Literal, Optional",
    "",
  ];

  // Generate nested BaseModel classes for composite text fields.
  // Note: fields with target="none" are emitted in the Pydantic code
  // (to preserve round-trip with pydantic_code as source of truth) but
  // are filtered out in the backend before the LLM run and in the UI
  // renderers that show fields to humans.
  for (const field of fields) {
    if (field.subfields && field.subfields.length > 0) {
      lines.push("");
      lines.push(`class ${subfieldClassName(field.name)}(BaseModel):`);
      const rule = resolveSubfieldRule(field.subfield_rule);
      for (const sf of field.subfields) {
        const required = resolveSubfieldRequired(sf.required);
        const ann = required && rule !== "at_least_one" ? "str" : "Optional[str]";
        // Sob at_least_one a anotação é sempre Optional e não consegue carregar
        // o `required` individual — ele viaja em json_schema_extra, só no caso
        // não-default (`True`; o default de subcampo é `false`), para manter o
        // texto — e portanto o pydantic_hash — byte-idêntico para quem não usa
        // a propriedade (issue #491; mesmo racional do `required` de campo em
        // `fieldExtra`).
        //
        // A chave é `subfield_required`, e não `required`, porque
        // `_flatten_nested_basemodels` (backend/services/llm_runner.py)
        // reaproveita o FieldInfo do subcampo inteiro ao achatar o modelo: o
        // extra sobe para uma *property* do JSON Schema enviado ao provider, e
        // `required` ali é palavra reservada (posição válida é no nível do
        // objeto, valor é array de strings). Nome inerte evita depender de o
        // conversor do provider descartar a chave — o do google_genai descarta,
        // um provider em strict mode recusaria.
        const extra =
          rule === "at_least_one" && required
            ? `, json_schema_extra={"subfield_required": True}`
            : "";
        lines.push(
          `    ${sf.key}: ${ann} = Field(${ann === "Optional[str]" ? "default=None, " : ""}description="${escapeString(sf.label)}"${extra})`
        );
      }
    }
  }

  lines.push("");
  lines.push(`class ${modelName}(BaseModel):`);

  if (fields.length === 0) {
    lines.push("    pass");
  }

  for (const field of fields) {
    const ann = fieldAnnotation(field);
    let desc = escapeString(field.description);
    if (field.type === "date") {
      desc += ". Formato: DD/MM/AAAA (use XX para partes desconhecidas)";
    }
    const sentinels = field.type === "date" ? resolveOptions(field.options) : null;
    if (sentinels) {
      const sentinelList = sentinels
        .map((o) => `\\"${escapeString(o)}\\"`)
        .join(", ");
      desc += `. Caso não seja possível informar a data, usar um dos seguintes valores: ${sentinelList}`;
    }
    const helpText = stripLikePython(field.help_text ?? "");
    if (helpText) {
      desc += `. Instrucoes: ${escapeString(helpText)}`;
    }
    const extra = fieldExtra(field);
    // Optional[...] sem default=None continua required no Pydantic v2; o
    // default=None garante que o código gerado seja utilizável standalone
    // e compatível com LLM que omita o campo (Optional).
    const defaultPart = field.condition ? "default=None, " : "";
    lines.push(
      `    ${field.name}: ${ann} = Field(${defaultPart}description="${desc}"${extra})`
    );
  }

  return lines.join("\n") + "\n";
}

// O schema Zod é a fonte única das regras estruturais e semânticas de campos.
export { validatePydanticFields as validateGUIFields } from "./pydantic-field";

// ---------- Detecção de conflito de condition ao remover opção ----------

export type ConditionConflict = {
  fieldName: string;
  fieldLabel: string;
  conditionKey: "equals" | "not_equals" | "in" | "not_in";
};

// Retorna os campos que referenciam `removedOption` em suas condições, quando
// a condition tem `field === triggerFieldName`. Usado para avisar o usuário
// (e oferecer auto-correção) antes de remover uma opção em uso.
export function findConditionConflicts(
  fields: PydanticField[],
  triggerFieldName: string,
  removedOption: string,
): ConditionConflict[] {
  const conflicts: ConditionConflict[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const c = f.condition;
    if (!c || c.field !== triggerFieldName) continue;

    // Os `.includes` abaixo checam UM valor (`removedOption`) contra a lista de
    // opções da própria condition do campo, uma vez por iteração — não há scan
    // repetido de array estável, então um Set não acelera nada (FP da regra).
    let conditionKey: ConditionConflict["conditionKey"] | null = null;
    if ("equals" in c && c.equals === removedOption) conditionKey = "equals";
    else if ("not_equals" in c && c.not_equals === removedOption)
      conditionKey = "not_equals";
    else if (
      "in" in c &&
      Array.isArray(c.in) &&
      // react-doctor-disable-next-line react-doctor/js-set-map-lookups
      c.in.includes(removedOption)
    )
      conditionKey = "in";
    else if (
      "not_in" in c &&
      Array.isArray(c.not_in) &&
      // react-doctor-disable-next-line react-doctor/js-set-map-lookups
      c.not_in.includes(removedOption)
    )
      conditionKey = "not_in";

    if (conditionKey) {
      conflicts.push({
        fieldName: f.name,
        fieldLabel: `Campo ${i + 1}`,
        conditionKey,
      });
    }
  }
  return conflicts;
}

// Remove `removedOption` das conditions afetadas. Se a condition usa equals/
// not_equals com o valor removido, apaga a condition inteira (não há valor
// alternativo); se usa in/not_in, filtra o array (e remove a condition se
// ficar vazio).
export function stripOptionFromConditions(
  fields: PydanticField[],
  triggerFieldName: string,
  removedOption: string,
): PydanticField[] {
  return fields.map((f) => {
    const c = f.condition;
    if (!c || c.field !== triggerFieldName) return f;

    if ("equals" in c && c.equals === removedOption) {
      const next = { ...f };
      delete next.condition;
      return next;
    }
    if ("not_equals" in c && c.not_equals === removedOption) {
      const next = { ...f };
      delete next.condition;
      return next;
    }
    if ("in" in c && Array.isArray(c.in) && c.in.includes(removedOption)) {
      const filtered = c.in.filter((v) => v !== removedOption);
      if (filtered.length === 0) {
        const next = { ...f };
        delete next.condition;
        return next;
      }
      return { ...f, condition: { ...c, in: filtered } };
    }
    if (
      "not_in" in c &&
      Array.isArray(c.not_in) &&
      c.not_in.includes(removedOption)
    ) {
      const filtered = c.not_in.filter((v) => v !== removedOption);
      if (filtered.length === 0) {
        const next = { ...f };
        delete next.condition;
        return next;
      }
      return { ...f, condition: { ...c, not_in: filtered } };
    }
    return f;
  });
}

// ---------- SHA-256 (pure, client-safe) ----------
// Implementação própria em TS puro para manter este módulo client-safe: o
// `crypto` do Node não pode ser importado aqui porque schema-utils.ts é
// bundlado em componentes client (FieldCard, EditFieldDialog). O resultado
// hex bate byte-a-byte com `hashlib.sha256` do Python e com
// `crypto.createHash("sha256")` do Node.

// Constantes do SHA-256 em module-level: `K` é imutável e reutilizável entre
// chamadas; `SHA256_H_INIT` é o seed dos hash words, copiado por chamada
// (`new Uint32Array(SHA256_H_INIT)`) porque `H` é mutado durante o cálculo.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const SHA256_H_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

function sha256Hex(input: string): string {
  const K = SHA256_K;
  const H = new Uint32Array(SHA256_H_INIT);

  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const numBlocks = Math.ceil((bytes.length + 9) / 64);
  const total = numBlocks * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  // length em bits como big-endian de 64 bits (bitLen cabe em 53 bits)
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(total - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let block = 0; block < numBlocks; block++) {
    const off = block * 64;
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 =
        rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = H[0],
      b = H[1],
      c = H[2],
      d = H[3],
      e = H[4],
      f = H[5],
      g = H[6],
      h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    H[0] = (H[0] + a) | 0;
    H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0;
    H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0;
    H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0;
    H[7] = (H[7] + h) | 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += (H[i] >>> 0).toString(16).padStart(8, "0");
  }
  return hex;
}

// ---------- Versionamento + auditoria de schema (pure, client-safe) ----------
// Primitivas extraídas de actions/schema.ts (#63) para que scripts fora do
// Next runtime importem a lógica canônica em vez de replicá-la. Ao adicionar
// uma propriedade nova a PydanticField, atualize aqui:
//   - snapshotOf (serialização para schema_change_log)
//   - classifyChange (estrutural=minor vs textual=patch)
//   - diffFields (entradas de auditoria por campo)
//   - fieldDiffIsStructural (reclassificação no backfill)
// junto com generatePydanticCode (acima) e compile_pydantic (backend).

// O hash de campo põe as opções na string pelo `repr(sorted(options))` do
// Python (`_field_hash` em backend/services/pydantic_compiler.py), que é a
// definição da fórmula. As funções abaixo reproduzem esse `repr` inteiro, e
// não só o caso comum: opção com apóstrofo, barra invertida, quebra de linha
// ou espaço não separável (comum em texto colado de PDF) mudaria o hash de um
// lado só, e o save no frontend e o `compile_pydantic` do backend carimbariam
// hashes diferentes para a mesma pergunta, derrubando os julgamentos presos a
// ela. Os casos ficam em backend/tests/field_hash_parity_cases.json, que as
// suítes dos dois lados leem.

// O `repr` do Python escapa todo caractere que `str.isprintable()` recusa, e
// essa recusa é definida por categoria Unicode (os grupos "Other" e
// "Separator"), com o espaço ASCII como única exceção, tratada no teste de
// `char` mais abaixo. O regex é a tradução dessa regra para o TS: um caractere
// que ele deixasse passar sem escape entraria cru na string do hash de um lado
// só. Limite: a categoria dos não atribuídos depende da versão do Unicode de
// cada runtime, então um caractere atribuído numa versão mais nova do que a do
// Python do backend ainda diverge.
const PYTHON_NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function pythonHexEscape(codePoint: number): string {
  if (codePoint <= 0xff) return "\\x" + codePoint.toString(16).padStart(2, "0");
  if (codePoint <= 0xffff) return "\\u" + codePoint.toString(16).padStart(4, "0");
  return "\\U" + codePoint.toString(16).padStart(8, "0");
}

const PYTHON_NAMED_ESCAPES = new Map([
  ["\\", "\\\\"],
  ["\t", "\\t"],
  ["\n", "\\n"],
  ["\r", "\\r"],
]);

function pythonCharRepr(char: string, quote: string): string {
  if (char === quote) return "\\" + char;
  const named = PYTHON_NAMED_ESCAPES.get(char);
  if (named) return named;
  if (char !== " " && PYTHON_NON_PRINTABLE.test(char)) {
    return pythonHexEscape(char.codePointAt(0)!);
  }
  return char;
}

function pythonStrRepr(value: string): string {
  // O Python só troca para aspas duplas quando há apóstrofo e não há aspas;
  // com os dois, fica no apóstrofo e escapa o apóstrofo.
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  // `Array.from` anda por code point, como o Python; indexar por unidade
  // UTF-16 partiria um emoji em duas metades escapadas.
  return quote + Array.from(value, (char) => pythonCharRepr(char, quote)).join("") + quote;
}

// `sorted` do Python ordena por code point; o `sort` do JS ordena por unidade
// UTF-16, e as duas ordens discordam quando um caractere fora do plano básico
// (emoji) encontra um de U+E000 a U+FFFF (formas de largura total, por
// exemplo), porque a metade alta do par substituto (U+D800 a U+DBFF) fica
// antes deles.
function compareCodePoints(a: string, b: string): number {
  const pointsA = Array.from(a, (char) => char.codePointAt(0)!);
  const pointsB = Array.from(b, (char) => char.codePointAt(0)!);
  const length = Math.min(pointsA.length, pointsB.length);
  for (let i = 0; i < length; i++) {
    if (pointsA[i] !== pointsB[i]) return pointsA[i] - pointsB[i];
  }
  return pointsA.length - pointsB.length;
}

function pythonSortedListRepr(values: string[]): string {
  return "[" + values.toSorted(compareCodePoints).map(pythonStrRepr).join(", ") + "]";
}

// Stringify canônico (chaves ordenadas, `undefined` omitido) para comparar
// valores que fazem round-trip pelo jsonb do Postgres, que normaliza a ordem
// das chaves — `JSON.stringify` cru sobre `condition`/`subfields` lidos do
// banco vs. autorados no cliente gera falso diff (bump minor com
// before == after no schema_change_log).
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      "{" +
      entries.map(([k, v]) => JSON.stringify(k) + ":" + stableStringify(v)).join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

// Hash estável por campo — espelha _field_hash do backend. Exclui `target`,
// `condition`, `help_text` (carregados estruturalmente) de propósito: mudá-los
// não invalida respostas já coletadas.
//
// `questionRevision` é o caminho para a instrução invalidar julgamentos quando
// quem edita declara que ela muda como responder: o contador sobe e o hash
// muda, e vereditos, pares "=", auto-revisões e decisões presos ao hash antigo
// caem pelo mecanismo que já existe. Ele só entra na string quando é um inteiro
// positivo; ausente (ou nulo, como vem de payload antigo do schema_change_log)
// deixa a string exatamente como era, e é isso que mantém todo hash gravado
// antes do contador existir válido.
export function computeFieldHash(
  name: string,
  type: string,
  options: string[] | null,
  description: string,
  questionRevision?: number | null,
): string {
  // Lista vazia conta como ausente, como o `if options` do Python.
  const resolvedOptions = resolveOptions(options);
  const optionsPart = resolvedOptions ? pythonSortedListRepr(resolvedOptions) : "";
  const revisionPart =
    questionRevision && questionRevision > 0 ? `|r${questionRevision}` : "";
  const content = `${name}|${type}|${optionsPart}|${description}${revisionPart}`;
  return sha256Hex(content).slice(0, 12);
}

// Hash do campo inteiro, pela mesma fórmula; é o que o save grava.
export function fieldHashOf(
  field: Pick<PydanticField, "name" | "type" | "options" | "description" | "question_revision">,
): string {
  return computeFieldHash(
    field.name,
    field.type,
    field.options,
    field.description,
    field.question_revision,
  );
}

// Uma só definição de "a instrução mudou", para o log de auditoria
// (`diffFields`) e para a pergunta de revisão no save concordarem.
export function helpTextChanged(
  before: Pick<PydanticField, "help_text">,
  after: Pick<PydanticField, "help_text">,
): boolean {
  return resolveOptionalText(before.help_text) !== resolveOptionalText(after.help_text);
}

export type ChangeType = "major" | "minor" | "patch";

// Classifica uma edição de schema:
// - PATCH: mudanças apenas em description/help_text/justification_prompt/
//   question_revision ou reordenação (sem mudança estrutural)
// - MINOR: adicionar/remover campo, adicionar/remover opção, mudar
//   type/target/required/subfields/condition
// - Retorna null quando não há mudança alguma.
//
// Derivado de `diffFields`, e não uma segunda enumeração das propriedades:
// as duas precisam concordar por construção. A invariante que o save depende
// (`classifyChange != null ⇒ diffFields != []`) vira tautologia aqui, em vez de
// algo a manter à mão em duas listas — foi justamente a divergência entre elas
// que quebrou o save ao reordenar campos (a reordenação classificava como patch
// e não gerava entrada, e a RPC recusa log vazio).
export function classifyChange(
  oldFields: PydanticField[],
  newFields: PydanticField[],
): ChangeType | null {
  const entries = diffFields(oldFields, newFields);
  if (entries.length === 0) return null;
  const structural = entries.some((entry) =>
    fieldDiffIsStructural(entry.before_value, entry.after_value),
  );
  return structural ? "minor" : "patch";
}

export function bumpVersion(
  current: { major: number; minor: number; patch: number },
  type: ChangeType,
): { major: number; minor: number; patch: number } {
  if (type === "major") {
    return { major: current.major + 1, minor: 0, patch: 0 };
  }
  if (type === "minor") {
    return { major: current.major, minor: current.minor + 1, patch: 0 };
  }
  return { major: current.major, minor: current.minor, patch: current.patch + 1 };
}

// Serializa um PydanticField para gravar em
// schema_change_log.before_value / after_value.
//
// `id` fica de fora como `hash`: e identidade, nao conteudo. O snapshot e a
// nocao canonica de "campo igual" (dirty, `sameFieldContent`, merge
// propriedade a propriedade) e a auditoria continua chaveada por nome — um id
// no snapshot faria todo rebase de rascunho legado acusar edicao inexistente.
//
// As propriedades com default implicito passam pelos resolvedores canonicos em
// vez de `?? null`: `snapshotOf` e a serializacao que `classifyChange`
// classifica, que a deteccao de dirty compara e que `mergeSchemas` le propriedade
// a propriedade, entao normalizar diferente em qualquer um deles fabrica conflito
// de merge sem edicao nenhuma — foi o que `hash`, `target` e `subfield_rule` ja
// causaram, um por rodada de revisao. Payloads gravados antes desta mudanca tem
// `null` nessas chaves; o diff de historico resolve os dois para o mesmo default.
//
// `subfields` era a excecao — comparado cru, com o default de `required` de
// cada subcampo por resolver — e por isso repetia o mesmo sintoma um nivel
// abaixo (issue #491). `normalizeSubfields` fecha isso; a normalizacao mora
// dentro do resolvedor, nao numa tabela paralela propriedade→default.
export function snapshotOf(field: PydanticField): Record<string, unknown> {
  return {
    name: field.name,
    type: field.type,
    description: field.description,
    help_text: resolveOptionalText(field.help_text),
    options: resolveOptions(field.options),
    target: resolveTarget(field.target),
    required: resolveRequired(field.required),
    subfields: normalizeSubfields(field.subfields),
    subfield_rule: resolveSubfieldRule(field.subfield_rule),
    allow_other: resolveAllowOther(field.allow_other),
    condition: field.condition ?? null,
    justification_prompt: resolveOptionalText(field.justification_prompt),
    question_revision: field.question_revision ?? null,
  };
}

// Serialização canônica do estado editável. `hash` fica de fora porque é
// metadado derivado no save; a comparação local não precisa recalcular um hash
// criptográfico a cada tecla.
export function serializeSchemaFields(fields: PydanticField[]): string {
  return stableStringify(fields.map(snapshotOf));
}

// Classifica um diff de schema_change_log (before/after por campo) como
// estrutural (minor) ou textual (patch). Add/remove são sempre estruturais.
// description / help_text / justification_prompt / question_revision são
// textuais (patch).
export function fieldDiffIsStructural(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  if (Object.keys(before).length === 0 || Object.keys(after).length === 0) return true;

  for (const k of ["type", "target", "required", "subfield_rule", "allow_other"]) {
    if (before[k] !== undefined || after[k] !== undefined) return true;
  }

  if (before.subfields !== undefined || after.subfields !== undefined) {
    // Normalizado como em `snapshotOf`/`diffFields`: payloads gravados antes
    // do #491 tem subcampo sem a chave `required`, e o backfill nao pode
    // reclassificar como estrutural um default que so virou explicito.
    const b = normalizeSubfields(before.subfields as SubfieldDef[] | null);
    const a = normalizeSubfields(after.subfields as SubfieldDef[] | null);
    if (stableStringify(b) !== stableStringify(a)) {
      return true;
    }
  }

  if (before.condition !== undefined || after.condition !== undefined) {
    if (stableStringify(before.condition ?? null) !== stableStringify(after.condition ?? null)) {
      return true;
    }
  }

  const bOpts = before.options;
  const aOpts = after.options;
  if (bOpts !== undefined || aOpts !== undefined) {
    const bArr = Array.isArray(bOpts) ? (bOpts as unknown[]) : [];
    const aArr = Array.isArray(aOpts) ? (aOpts as unknown[]) : [];
    const bSet = new Set(bArr);
    const aSet = new Set(aArr);
    const sameSet = bSet.size === aSet.size && [...bSet].every((x) => aSet.has(x));
    // Mesmo conjunto com contagens diferentes (uma opcao duplicada some) muda o
    // que o respondente pode escolher, entao e estrutural — so reordenar dentro
    // do mesmo multiconjunto e que e textual. Sem o teste de comprimento, esta
    // funcao classificaria como patch o que `classifyChange` classifica como
    // minor, e o backfill reclassificaria entradas historicas divergindo do
    // save que as gravou.
    if (!sameSet || bArr.length !== aArr.length) return true;
  }
  return false;
}

export interface SchemaLogEntry {
  field_name: string;
  change_summary: string;
  before_value: Record<string, unknown>;
  after_value: Record<string, unknown>;
}

// Sentinelas de `field_name` para entradas de auditoria cujo escopo é o projeto,
// não um campo. `schema_change_log.field_name` é NOT NULL, então essas entradas
// precisam de algum nome; os parênteses garantem que ele jamais colida com um
// campo real, porque PYTHON_IDENTIFIER rejeita "(" (ver `pydanticFieldNameIssue`
// em pydantic-field.ts). Quem reconstrói snapshots a partir do log precisa
// pulá-las: elas não descrevem o estado de nenhum campo.
export const PROJECT_LOG_FIELD_NAME = "(projeto)";
export const ORDER_LOG_FIELD_NAME = "(ordem)";

export function isProjectScopedLogEntry(fieldName: string): boolean {
  return (
    fieldName === PROJECT_LOG_FIELD_NAME || fieldName === ORDER_LOG_FIELD_NAME
  );
}

// A ordem é comparada apenas entre os campos presentes nos dois lados: assim
// adicionar ou remover um campo não é relatado como reordenação, e o que sobra
// é a mudança de ordem propriamente dita.
function commonFieldOrder(
  fields: PydanticField[],
  present: ReadonlyMap<string, PydanticField>,
): string[] {
  return fields.filter((f) => present.has(f.name)).map((f) => f.name);
}

// Monta as entradas de auditoria por campo (added / removed / modified)
// comparando o estado antigo e o novo do schema.
//
// Reordenar campos também gera entrada: a ordem é auditável por si (define a
// sequência em que o pesquisador responde as perguntas) e é o que sustenta a
// invariante `classifyChange(...) != null ⇒ diffFields(...).length > 0`, exigida
// por `commit_project_schema`, que recusa uma mudança de versão sem histórico.
export function diffFields(
  oldFields: PydanticField[],
  newFields: PydanticField[],
): SchemaLogEntry[] {
  const oldMap = new Map(oldFields.map((f) => [f.name, f]));
  const newMap = new Map(newFields.map((f) => [f.name, f]));
  const logEntries: SchemaLogEntry[] = [];

  // Campos adicionados: sem entry anterior
  for (const f of newFields) {
    if (oldMap.has(f.name)) continue;
    logEntries.push({
      field_name: f.name,
      change_summary: "campo adicionado",
      before_value: {},
      after_value: snapshotOf(f),
    });
  }

  // Campos removidos: sem entry atual
  for (const o of oldFields) {
    if (newMap.has(o.name)) continue;
    logEntries.push({
      field_name: o.name,
      change_summary: "campo removido",
      before_value: snapshotOf(o),
      after_value: {},
    });
  }

  // Campos modificados: compara atributo por atributo
  for (const f of newFields) {
    const old = oldMap.get(f.name);
    if (!old) continue;
    const diffs: string[] = [];
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};

    if (old.description !== f.description) {
      diffs.push("descrição");
      before.description = old.description;
      after.description = f.description;
    }
    if (helpTextChanged(old, f)) {
      diffs.push("instruções");
      before.help_text = resolveOptionalText(old.help_text);
      after.help_text = resolveOptionalText(f.help_text);
    }
    const oldOpts = resolveOptions(old.options);
    const newOpts = resolveOptions(f.options);
    if (JSON.stringify(oldOpts) !== JSON.stringify(newOpts)) {
      diffs.push(f.type === "text" ? "respostas padronizadas" : "opções");
      before.options = oldOpts;
      after.options = newOpts;
    }
    if (old.type !== f.type) {
      diffs.push("tipo");
      before.type = old.type;
      after.type = f.type;
    }
    if (resolveTarget(old.target) !== resolveTarget(f.target)) {
      diffs.push("alvo");
      before.target = resolveTarget(old.target);
      after.target = resolveTarget(f.target);
    }
    if (resolveRequired(old.required) !== resolveRequired(f.required)) {
      diffs.push("obrigatório");
      before.required = resolveRequired(old.required);
      after.required = resolveRequired(f.required);
    }
    const oldRule = resolveSubfieldRule(old.subfield_rule);
    const newRule = resolveSubfieldRule(f.subfield_rule);
    if (oldRule !== newRule) {
      diffs.push("regra de subcampos");
      before.subfield_rule = oldRule;
      after.subfield_rule = newRule;
    }
    if (resolveAllowOther(old.allow_other) !== resolveAllowOther(f.allow_other)) {
      diffs.push("permite outro");
      before.allow_other = resolveAllowOther(old.allow_other);
      after.allow_other = resolveAllowOther(f.allow_other);
    }
    const oldSubs = normalizeSubfields(old.subfields);
    const newSubs = normalizeSubfields(f.subfields);
    if (stableStringify(oldSubs) !== stableStringify(newSubs)) {
      diffs.push("subcampos");
      before.subfields = oldSubs;
      after.subfields = newSubs;
    }
    const oldCond = stableStringify(old.condition ?? null);
    const newCond = stableStringify(f.condition ?? null);
    if (oldCond !== newCond) {
      diffs.push("condição");
      before.condition = old.condition ?? null;
      after.condition = f.condition ?? null;
    }
    const oldPrompt = resolveOptionalText(old.justification_prompt);
    const newPrompt = resolveOptionalText(f.justification_prompt);
    if (oldPrompt !== newPrompt) {
      diffs.push("prompt de justificativa");
      before.justification_prompt = oldPrompt;
      after.justification_prompt = newPrompt;
    }
    // Registrado porque entra no hash: o backfill e a invariante de
    // `answer_field_hashes` reconstroem o hash de cada versão a partir de
    // before/after, e sem o contador aqui reconstruiriam o hash anterior à
    // revisão. Não é estrutural (a classificação segue a da instrução, patch).
    if ((old.question_revision ?? null) !== (f.question_revision ?? null)) {
      diffs.push("revisão da pergunta");
      before.question_revision = old.question_revision ?? null;
      after.question_revision = f.question_revision ?? null;
    }

    if (diffs.length > 0) {
      logEntries.push({
        field_name: f.name,
        change_summary: diffs.join(", "),
        before_value: before,
        after_value: after,
      });
    }
  }

  const oldOrder = commonFieldOrder(oldFields, newMap);
  const newOrder = commonFieldOrder(newFields, oldMap);
  if (stableStringify(oldOrder) !== stableStringify(newOrder)) {
    logEntries.push({
      field_name: ORDER_LOG_FIELD_NAME,
      change_summary: "ordem dos campos alterada",
      before_value: { order: oldOrder },
      after_value: { order: newOrder },
    });
  }

  return logEntries;
}

// O contador de revisão da pergunta só sobe. Campo (casado por `id`) que volta
// sem ele, ou com valor menor que o salvo, herda o salvo: baixar o contador
// devolveria o hash anterior à revisão e reviveria os vereditos, pares,
// auto-revisões e decisões que o "Muda como responder" derrubou. Herdar, e não
// recusar, porque quem perde o contador (JSON escrito à mão para
// `apply-decisions.ts`, rascunho que não o recebeu) não quis desfazer nada.
// Devolve o próprio array quando não há o que herdar.
export function inheritQuestionRevisions(
  savedFields: readonly PydanticField[],
  fields: PydanticField[],
): PydanticField[] {
  const savedRevision = new Map(
    savedFields.map((field) => [field.id, field.question_revision ?? 0]),
  );
  const lowered = (field: PydanticField) =>
    (field.question_revision ?? 0) < (savedRevision.get(field.id) ?? 0);
  if (!fields.some(lowered)) return fields;
  return fields.map((field) =>
    lowered(field)
      ? { ...field, question_revision: savedRevision.get(field.id) }
      : field,
  );
}

// Teto do código Pydantic, o mesmo `_MAX_CODE_LENGTH` de
// `backend/services/pydantic_compiler.py`: acima dele o backend recusa o
// código, e o projeto salvo deixaria de compilar (LLM, recuperação de campos).
export const MAX_PYDANTIC_CODE_LENGTH = 64 * 1024;

// O backend mede com o `len()` do Python, que conta code points; `.length`
// conta unidades UTF-16 e daria duas por emoji.
export function pydanticCodeLength(code: string): number {
  return Array.from(code).length;
}

// Mensagem de recusa quando o código passa do teto, ou `null`. Um schema que
// já estava acima dele (gravado antes desta checagem) ainda aceita o save que
// o encurta: recusar deixaria o coordenador sem caminho de volta pelo
// `EditFieldDialog`, que salva um campo por vez.
function pydanticCodeSizeError(code: string, previousCode: () => string): string | null {
  const length = pydanticCodeLength(code);
  if (length <= MAX_PYDANTIC_CODE_LENGTH) return null;
  if (length < pydanticCodeLength(previousCode())) return null;
  const format = (n: number) => n.toLocaleString("pt-BR");
  return (
    `O schema ficou grande demais para salvar: o código gerado tem ${format(length)} caracteres ` +
    `e o limite é ${format(MAX_PYDANTIC_CODE_LENGTH)}. Encurte descrições, instruções ou opções.`
  );
}

export interface SchemaPersistencePlan {
  changeType: ChangeType | null;
  bumped: { major: number; minor: number; patch: number };
  logEntries: SchemaLogEntry[];
  code: string;
  /**
   * Preenchido quando o código passa do teto do backend: quem persiste recusa
   * o save com esta mensagem.
   */
  codeSizeError: string | null;
  hash: string;
  fieldsWithHash: PydanticField[];
}

// Calcula tudo que uma troca de schema precisa persistir — classificação,
// versão, log de auditoria, código Pydantic e hash — sem escrever nada.
// Extraído para eliminar a duplicação entre `saveSchemaFromGUI`
// (src/actions/schema.ts, autenticado via Clerk/RLS) e o script
// `apply-decisions.ts` (fora do runtime Next, service-role key): os dois
// clientes Supabase e as regras de revalidação de cache continuam
// específicos de cada chamador, mas o que calcular é a mesma coisa e não
// deve ser reimplementado em paralelo (risco de drift — ver #63/PR #352).
export function planSchemaPersistence(
  oldFields: PydanticField[],
  submittedFields: PydanticField[],
  current: { major: number; minor: number; patch: number },
): SchemaPersistencePlan {
  const newFields = inheritQuestionRevisions(oldFields, submittedFields);
  const changeType = classifyChange(oldFields, newFields);
  const bumped = changeType ? bumpVersion(current, changeType) : current;
  const logEntries = diffFields(oldFields, newFields);
  const code = generatePydanticCode(newFields);
  const hash = sha256Hex(code).slice(0, 16);
  const fieldsWithHash = newFields.map((f) => ({
    ...f,
    hash: fieldHashOf(f),
  }));
  const codeSizeError = pydanticCodeSizeError(code, () => generatePydanticCode(oldFields));
  return { changeType, bumped, logEntries, code, codeSizeError, hash, fieldsWithHash };
}
