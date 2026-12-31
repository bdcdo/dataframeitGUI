import {
  buildFieldHashMap,
  parseAnswerProvenance,
  type AnswerProvenance,
} from "@/lib/answer-staleness";
import { withoutBlankText } from "@/lib/blank-text";
import { isCodingComplete } from "@/lib/coding-completeness";
import { dropHiddenConditionals, isFieldVisible } from "@/lib/conditional";
import { isOtherValue } from "@/lib/other-option";
import { isHumanField, resolveAllowOther } from "@/lib/pydantic-field";
import { stableStringify } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";

const hasOwn = (value: object, key: string): boolean => Object.hasOwn(value, key);

function isAllowedOption(field: PydanticField, value: unknown): value is string {
  return (
    (typeof value === "string" && (field.options ?? []).includes(value)) ||
    (resolveAllowOther(field.allow_other) && isOtherValue(value))
  );
}

function keepIfStillPresentable(field: PydanticField, value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (!field.options) return value;
  if (field.type === "single") {
    // O "Outro" enviado sem texto fica gravado como "". Descartá-lo aqui esconderia, ao
    // reabrir, a condicional por diferença (`not_equals`) que a tela mostrava no envio.
    return value === "" || isAllowedOption(field, value) ? value : undefined;
  }
  if (field.type === "multi") {
    const kept = Array.isArray(value) ? value.filter((item) => isAllowedOption(field, item)) : [];
    return kept.length > 0 ? kept : undefined;
  }
  return value;
}

// Projeção canônica das respostas armazenadas que pode ser exibida pelo
// formulário atual. O valor bruto permanece no banco até que o pesquisador
// altere explicitamente a projeção apresentada.
export function sanitizeStoredAnswers(
  allFields: PydanticField[],
  answers: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!answers) return {};
  if (allFields.length === 0) return answers;

  const entries: Array<[string, unknown]> = [];
  for (const field of allFields.filter(isHumanField)) {
    if (!hasOwn(answers, field.name)) continue;
    const kept = keepIfStillPresentable(field, answers[field.name]);
    if (kept !== undefined) entries.push([field.name, kept]);
  }
  const clean = Object.fromEntries(entries) as Record<string, unknown>;
  return dropHiddenConditionals(allFields, clean);
}

export interface PersistedResponseSnapshot {
  submittedAnswers: Record<string, unknown>;
  persistedAnswers: Record<string, unknown>;
  provenance: AnswerProvenance;
  // True quando ESTE save gravou proveniência do schema de HOJE no mapa
  // per-campo — o sinal único que autoriza promover as colunas de versão da
  // response (`schema_version_*`, ver `buildSaveWrite`).
  // É simétrico ao mapa por construção: vem do MESMO ponto que decide quais
  // hashes ficam com a época de hoje (`reconcileProvenance`), cobrindo os
  // três ramos em que isso acontece:
  //   - codificação nova (o schema de hoje é o da codificação);
  //   - recodificação COMPLETA que tira a linha do legado (#548) — submit
  //     explícito que estampa o mapa corrente inteiro;
  //   - revisão de valor numa response não-legacy (#529) — `changedFieldNames ∩
  //     persistedAnswers ≠ ∅`.
  // "Trafegou no formulário" ou re-confirmar o mesmo valor sem recodificar NÃO
  // conta: a linha conserva a época e fica fora do gate `latest_major` até ser
  // de fato recodificada.
  stampsCurrentSchema: boolean;
}

/**
 * Snapshot da response anterior do mesmo respondente para o documento, ou
 * `null` quando a codificação começa agora. Os dois dados vêm juntos num só
 * campo porque a distinção "não existe response" × "existe sem proveniência
 * (legacy)" decide qual mapa de hashes é gravado — e um par solto
 * (`storedHashes` ausente + flag de codificação nova) permitiria representar a
 * combinação impossível "codificação nova com snapshot anterior".
 */
interface ExistingResponseSnapshot {
  answers: Record<string, unknown> | null | undefined;
  provenance: AnswerProvenance;
}

interface BuildPersistedResponseSnapshotParams {
  fields: PydanticField[];
  existing: ExistingResponseSnapshot | null;
  rawSubmittedAnswers: Record<string, unknown>;
  /**
   * `field.hash` de cada pergunta que a tela mostrava. É ele que carimba a
   * resposta, e não o atual, quando o formulário mudou com a tela aberta (a
   * definição da #216: o hash da pergunta como foi apresentada).
   */
  presentedHashes: Readonly<Record<string, string>>;
  /**
   * Perguntas alteradas cuja resposta anterior a pessoa confirmou, uma a uma.
   * Quem chama já conferiu que estavam em aberto para ela. Vale o que a tela
   * mostrava: opção que saiu da pergunta sai também da resposta.
   */
  confirmedFields?: readonly string[];
}

// Tira a resposta da pergunta criada depois que o formulário abriu: ela pode ter sido
// respondida em outra aba, e a ausência no envio não é pedido para apagá-la. Envio sem
// hash nenhum é de quem não diz o que mostrava.
function withoutUnseen(
  fields: PydanticField[],
  answers: Record<string, unknown>,
  {
    presentedHashes,
    rawSubmittedAnswers,
  }: Pick<BuildPersistedResponseSnapshotParams, "presentedHashes" | "rawSubmittedAnswers">,
): Record<string, unknown> {
  if (Object.keys(presentedHashes).length === 0) return answers;
  const unseen = new Set(
    fields
      .filter(
        ({ name, hash }) =>
          hash && !hasOwn(presentedHashes, name) && !hasOwn(rawSubmittedAnswers, name),
      )
      .map(({ name }) => name),
  );
  return Object.fromEntries(Object.entries(answers).filter(([name]) => !unseen.has(name)));
}

function withoutBlankTexts(answers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(answers).map(([name, value]) => [name, withoutBlankText(value)]),
  );
}

function samePresentedValue(
  presented: Record<string, unknown>,
  submitted: Record<string, unknown>,
  fieldName: string,
): boolean {
  const wasPresented = hasOwn(presented, fieldName);
  const wasSubmitted = hasOwn(submitted, fieldName);
  if (wasPresented !== wasSubmitted) return false;
  if (!wasPresented) return true;
  return stableStringify(presented[fieldName]) === stableStringify(submitted[fieldName]);
}

function reconcileAnswers(
  storedAnswers: Record<string, unknown> | null | undefined,
  presentedAnswers: Record<string, unknown>,
  submittedAnswers: Record<string, unknown>,
  confirmedFields: readonly string[],
): { persistedAnswers: Record<string, unknown>; changedFieldNames: Set<string> } {
  const persistedAnswers: Record<string, unknown> = storedAnswers ? { ...storedAnswers } : {};
  const changedFieldNames = new Set<string>();
  const comparedFieldNames = new Set([
    ...Object.keys(presentedAnswers),
    ...Object.keys(submittedAnswers),
    ...confirmedFields,
  ]);
  const confirmed = new Set(confirmedFields);

  for (const fieldName of comparedFieldNames) {
    if (
      !confirmed.has(fieldName) &&
      samePresentedValue(presentedAnswers, submittedAnswers, fieldName)
    ) continue;
    changedFieldNames.add(fieldName);
    if (hasOwn(submittedAnswers, fieldName)) {
      persistedAnswers[fieldName] = submittedAnswers[fieldName];
    } else {
      delete persistedAnswers[fieldName];
    }
  }
  return { persistedAnswers, changedFieldNames };
}

function indexConditionalsByTrigger(fields: PydanticField[]): Map<string, PydanticField[]> {
  const conditionalsByTrigger = new Map<string, PydanticField[]>();
  for (const field of fields) {
    if (!field.condition) continue;
    const triggerName = field.condition.field.split(".", 1)[0];
    const siblings = conditionalsByTrigger.get(triggerName) ?? [];
    siblings.push(field);
    conditionalsByTrigger.set(triggerName, siblings);
  }
  return conditionalsByTrigger;
}

function becameHidden(
  field: PydanticField,
  previousAnswers: Record<string, unknown>,
  currentAnswers: Record<string, unknown>,
): boolean {
  return isFieldVisible(field, previousAnswers) && !isFieldVisible(field, currentAnswers);
}

function dropConditionalsAffectedByChanges(
  fields: PydanticField[],
  storedAnswers: Record<string, unknown> | null | undefined,
  answers: Record<string, unknown>,
  changedFieldNames: Set<string>,
): Record<string, unknown> {
  // A projeção pode ter omitido um filho stale antes da comparação. Derivar
  // a invalidação pelo grafo das conditions mantém esse filho ligado à
  // alteração deliberada do gatilho. A cascata só avança quando a visibilidade
  // canônica passa de visível para oculta; um intermediário ainda visível não
  // autoriza apagar descendentes que já estavam ocultos por outro motivo.
  const previousAnswers = storedAnswers ?? {};
  const conditionalsByTrigger = indexConditionalsByTrigger(fields);
  const pendingTriggerNames = [...changedFieldNames];
  const queuedTriggerNames = new Set(pendingTriggerNames);
  let persistedAnswers = answers;

  for (let index = 0; index < pendingTriggerNames.length; index += 1) {
    const changedTriggerName = pendingTriggerNames[index];
    for (const field of conditionalsByTrigger.get(changedTriggerName) ?? []) {
      if (!becameHidden(field, previousAnswers, persistedAnswers)) continue;
      persistedAnswers = dropHiddenConditionals([field], persistedAnswers);
      if (queuedTriggerNames.has(field.name)) continue;
      pendingTriggerNames.push(field.name);
      queuedTriggerNames.add(field.name);
    }
  }

  return persistedAnswers;
}

function withAnswerProvenanceFallback(
  hashes: Record<string, string | null>,
  persistedAnswers: Record<string, unknown>,
): AnswerProvenance {
  // Resposta preservada de um campo que saiu do schema: a chave prova que ele
  // existia, o `null` admite que a proveniência não é mais reconstruível.
  for (const fieldName of Object.keys(persistedAnswers)) {
    if (!hasOwn(hashes, fieldName)) hashes[fieldName] = null;
  }
  // Pelo parse porque o mapa ainda pode estar vazio: projeto sem campos e sem
  // respostas não tem proveniência por campo a declarar.
  return parseAnswerProvenance(hashes);
}

// O conjunto de CHAVES responde "quais campos existiam quando esta codificação
// foi feita" (`fieldExistedWhenCoded`); o VALOR responde "contra qual versão do
// campo esta resposta foi dada" (`isFieldStale`). Por isso o mapa é herdado, não
// recarimbado: partir do schema de hoje faria toda codificação anterior a um
// bump "passar a dever" os campos novos e reaparecer como pendente sem o
// pesquisador ter feito nada (#520). Um campo novo só entra quando é de fato
// respondido — aí a chave é verdadeira e o hash atual é a proveniência correta.
// Nomes dos campos revisados neste save cujo valor persiste — o conjunto que
// ganha o hash de HOJE no ramo de herança de `reconcileProvenance`. Um
// campo revisado que ficou oculto/apagado (fora de `persistedAnswers`) não
// entra.
function revisedPersistedFieldNames(
  persistedAnswers: Record<string, unknown>,
  changedFieldNames: Set<string>,
): string[] {
  return [...changedFieldNames].filter((fieldName) => hasOwn(persistedAnswers, fieldName));
}

// O mapa per-campo reconciliado E se ESTE save gravou proveniência do schema de
// hoje nele. Os dois saem juntos porque a decisão é uma só, tomada aqui: quem
// consumir o sinal separado do mapa poderia divergir dele (foi o que quase
// aconteceu ao fundir #529 com #548 — o sinal derivado de `changedFieldNames`
// não enxergava a via de saída legacy). `stampsCurrentSchema` é o que autoriza
// promover as colunas de versão em `save_coding_response`.
interface ReconciledProvenance {
  provenance: AnswerProvenance;
  stampsCurrentSchema: boolean;
}

function reconcileProvenance(
  fields: PydanticField[],
  existing: ExistingResponseSnapshot | null,
  persistedAnswers: Record<string, unknown>,
  changedFieldNames: Set<string>,
  { presentedHashes, confirmedFields = [] }: Pick<BuildPersistedResponseSnapshotParams, "presentedHashes" | "confirmedFields">,
): ReconciledProvenance {
  const currentHashes = buildFieldHashMap(fields);
  const answeredHashes = Object.fromEntries(
    Object.entries(currentHashes).map(([name, hash]) => [
      name,
      hasOwn(presentedHashes, name) ? presentedHashes[name] : hash,
    ]),
  );

  // Codificação nova: o schema de hoje É o schema da codificação, então todo
  // campo dele existia e nenhum obrigatório em branco deve ser perdoado.
  if (!existing) {
    return {
      provenance: withAnswerProvenanceFallback(answeredHashes, persistedAnswers),
      stampsCurrentSchema: true,
    };
  }

  // `legacy_unknown` é "não dá para inferir quais campos existiam", lido como
  // "todos existiam". Acrescentar chaves a ele inverteria o sentido em "só
  // estes existiam", perdoando obrigatórios que ficaram em branco de verdade.
  // Permanece grosseiro até que uma codificação nova estabeleça proveniência.
  //
  // Via de saída (#548): uma recodificação COMPLETA contra o schema ATUAL é o
  // único momento em que dá para afirmar que todos os campos de hoje existiam.
  // Aí estampamos o schema inteiro como uma codificação nova, saindo do
  // legado e marcando `stampsCurrentSchema` — o que libera
  // `save_coding_response` a promover `schema_version_*`, e a
  // response volta à fila `latest_major`. Uma gravação parcial conserva o
  // legado, mantendo o fallback de staleness conservador.
  //
  // Até o #608 a promoção era gateada também pelo canal de escrita
  // (`promoteLegacyIfComplete`, falso no auto-save, que não atestava nada).
  // Removido o auto-save, toda escrita que chega aqui é submit explícito: a
  // completude do conjunto gravado voltou a ser a condição inteira.
  if (existing.provenance.kind === "legacy_unknown") {
    if (isCodingComplete(fields, persistedAnswers)) {
      return {
        provenance: withAnswerProvenanceFallback(answeredHashes, persistedAnswers),
        stampsCurrentSchema: true,
      };
    }
    return { provenance: existing.provenance, stampsCurrentSchema: false };
  }

  const hashes = { ...existing.provenance.hashes };
  // Só o que o pesquisador revisou neste save ganha a proveniência de hoje;
  // o resto conserva a versão contra a qual foi respondido. Se algum campo foi
  // de fato revisado (#529), este save estampou proveniência corrente.
  // A confirmação de uma opcional em branco também é revisão, sem valor a gravar.
  const revised = [
    ...new Set([...revisedPersistedFieldNames(persistedAnswers, changedFieldNames), ...confirmedFields]),
  ];
  for (const fieldName of revised) {
    hashes[fieldName] = answeredHashes[fieldName] ?? null;
  }
  return {
    provenance: withAnswerProvenanceFallback(hashes, persistedAnswers),
    stampsCurrentSchema: revised.some((name) => hashes[name] === (currentHashes[name] ?? null)),
  };
}

// Reconcilia o snapshot armazenado com o formulário atual sem confundir
// "trafegou no formulário" com "foi revisado". Respostas e hashes são
// produzidos juntos para não permitir proveniência incompatível com o valor.
export function buildPersistedResponseSnapshot({
  fields,
  existing,
  rawSubmittedAnswers,
  presentedHashes,
  confirmedFields = [],
}: BuildPersistedResponseSnapshotParams): PersistedResponseSnapshot {
  const storedAnswers = existing?.answers;
  // A leitura sem schema expõe o JSON bruto por compatibilidade, mas não há
  // controles capazes de representar essas chaves no formulário. Portanto,
  // um submit vazio não pode ser interpretado como pedido para apagá-las.
  const presentedAnswers =
    fields.length === 0
      ? {}
      : withoutUnseen(fields, sanitizeStoredAnswers(fields, storedAnswers), {
          presentedHashes,
          rawSubmittedAnswers,
        });
  const submittedAnswers = dropHiddenConditionals(fields, withoutBlankTexts(rawSubmittedAnswers));
  const reconciled = reconcileAnswers(
    storedAnswers,
    // Os dois lados normalizados: reenviar sem mexer no "   " já gravado não é revisão.
    withoutBlankTexts(presentedAnswers),
    submittedAnswers,
    confirmedFields,
  );
  const persistedAnswers = dropConditionalsAffectedByChanges(
    fields,
    storedAnswers,
    reconciled.persistedAnswers,
    reconciled.changedFieldNames,
  );
  const { provenance, stampsCurrentSchema } = reconcileProvenance(
    fields,
    existing,
    persistedAnswers,
    reconciled.changedFieldNames,
    { presentedHashes, confirmedFields },
  );

  return { submittedAnswers, persistedAnswers, provenance, stampsCurrentSchema };
}
