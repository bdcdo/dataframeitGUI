import {
  CODING_DRAFT_FORMAT_VERSION,
  classifyCodingDraft,
  codingDraftStorageKey,
  codingDraftUserPrefix,
  diffCodingSnapshots,
  envelopeMatchesScope,
  readCodingDraft,
  withHeldDraft,
  type CodingDraftContent,
  type CodingDraftEnvelope,
  type CodingDraftRecovery,
  type CodingDraftScope,
  type CodingSnapshot,
  type HeldDraft,
} from "@/lib/coding-draft";
import { makeId } from "@/lib/utils";
import type { PydanticField } from "@/lib/types";

// Acesso ao localStorage para o rascunho local de respostas (#608): leitura,
// compare-and-swap, remoção e coleta de lixo. Sem React e sem estado próprio —
// cada função recebe o escopo e devolve um resultado tipado, e nenhuma delas
// lança (storage indisponível vira `unavailable`, nunca exceção na tela).
//
// A camada acima (`useCodingDrafts`) cuida do ciclo de vida React; a de baixo
// (`lib/coding-draft.ts`) é pura e não conhece `window`.

const DRAFT_DEBOUNCE_MS = 300;

// Um slot por documento escala para centenas de chaves, e o padrão herdado de
// `useSchemaDraft` (um slot por projeto) não tem GC, TTL nem teto — lá isso
// nunca importou. Aqui importa, e as três coisas entram junto com a feature:
// quota estourada degrada em silêncio, que é exatamente o modo de falha que
// esta issue existe para eliminar.
//
// Três limitações conhecidas e aceitas, registradas aqui para não se perderem
// (ver #608). Primeiro, retenção: o envelope guarda RESPOSTAS de codificação em
// claro no `localStorage` por até 30 dias, e nada o limpa no logout — decisão
// de produto de 22/12/2026 (#633), para que sair não custe trabalho. A chave
// isola usuários entre si, mas não protege contra quem tenha acesso ao mesmo
// perfil de navegador — em máquina compartilhada, o isolamento real é o perfil,
// não esta chave. Segundo, o teto é por USUÁRIO e não por projeto: uma sessão
// longa num projeto pode evictar o rascunho mais antigo de outro projeto do
// mesmo usuário. Terceiro, envelope de formato maior não tem limite superior
// nenhum: este build não pode apagá-lo (é de uma aba que sabe mais) e ele
// tampouco conta para o teto, sob pena de empurrar rascunho nosso para fora —
// ver `GcVerdict`. Só morde se um formato novo proliferar entre abas, e quem
// pode limpá-lo é justamente a aba que sabe lê-lo. As três são aceitáveis
// enquanto o rascunho for uma rede de segurança de curta duração; deixam de ser
// se ele virar armazenamento primário.
export const DRAFT_TTL_DAYS = 30;
const DRAFT_TTL_MS = DRAFT_TTL_DAYS * 24 * 60 * 60 * 1000;
// Exportado para a suíte: um teste que repetisse o `100` passaria a mentir no
// dia em que a política mudar, e é justamente o comportamento no teto que ele
// existe para fixar.
export const MAX_DRAFTS_PER_USER = 100;

interface DocDraftState {
  // O que estava na tela quando este rascunho nasceu.
  base: CodingSnapshot;
  // Conteúdo pendente de escrita, ou `null` quando o documento está limpo.
  draft: CodingSnapshot | null;
  // O que está no slot e a tela não mostra — ver `HeldDraft`. Toda escrita o
  // leva junto; só sai por "Descartar" ou quando deixa de ter conteúdo próprio.
  held: HeldDraft | null;
  // A última oferta feita para este documento, para refazê-la na volta a ele.
  recovery: CodingDraftRecovery;
  // Token do envelope que queremos gravar (rotaciona a cada edição).
  writeToken: string | null;
  // "O que esta aba gravou por último e ainda acredita ser dela". É SEMPRE por
  // ele que se apaga — nunca pelo token submetido: o debounce rotaciona o token
  // durante o save, e apagar pelo token errado deixa o envelope órfão E zera
  // `persistedToken`, envenenando toda escrita seguinte da sessão.
  persistedToken: string | null;
}

export interface CodingDraftsApi {
  // Registra a edição corrente. Idempotente: conteúdo igual ao baseline limpa o
  // slot em vez de gravar rascunho vazio.
  //
  // O baseline NÃO é parâmetro. Ele é estabelecido na abertura do documento (a
  // partir do que o servidor entregou) e rebaseado por `submitConfirmed`, e o
  // hook é seu dono único. Quando o consumidor também o passava a cada tecla,
  // havia duas fontes para o mesmo fato e a do consumidor sempre vencia — o que
  // tornava o rebase pós-envio inobservável e deixava um `base` stale entrar no
  // envelope. Sem o parâmetro, esse estado não é construível.
  recordDraft(docId: string, draft: CodingSnapshot): void;
  // Devolve o conteúdo a aplicar e marca a oferta como resolvida. NÃO apaga o
  // envelope: retomar não é enviar, e o trabalho segue não-enviado.
  restoreDraft(docId: string): CodingSnapshot | null;
  // Devolve se o documento ainda tem edição na tela que não foi enviada.
  discardDraft(docId: string): boolean;
  // Chamado quando o servidor confirmou a ESCRITA (`success: true`), inclusive
  // quando o documento segue pendente por obrigatória em aberto. Devolve `true`
  // quando sobrou no slot algo que não foi enviado: quem chama não deve sair do
  // documento, que pode não voltar à fila, sem a pesquisadora decidir sobre ele.
  submitConfirmed(docId: string, saved: CodingSnapshot): boolean;
  // Abre um documento: estabelece o baseline a partir do que o servidor
  // entregou e classifica o slot. Chamado de um effect pelo consumidor — e não
  // recebido como parâmetro — porque o documento ativo só é conhecido DEPOIS dos
  // hooks de modo, que por sua vez precisam do `recordDraft` daqui.
  //
  // Como a leitura do storage acontece só aqui, e effects não rodam no SSR, o
  // primeiro render do cliente é idêntico ao do servidor por construção: nenhuma
  // flag de hidratação é necessária.
  //
  // `formKeepsEdits` diz se o formulário reabre com as edições desta sessão
  // (Atribuídos, que as guarda num reducer) ou com o que veio do servidor
  // (Explorar, cujo formulário é remontado). É o que decide se há algo a
  // oferecer de volta.
  openDocument(
    docId: string | null,
    remote: CodingSnapshot | null,
    formKeepsEdits: boolean,
  ): void;
  // Grava agora tudo o que o debounce ainda devia. Existe para a saída por
  // navegação SPA, que não dispara `beforeunload`/`pagehide`/`visibilitychange`
  // — os três gatilhos em que o flush já acontecia.
  flushAll(): void;
  // Existe um envelope gravado para este documento AGORA? Consulta o storage, e
  // não o estado em memória: quem pergunta é o aviso de saída, que afirma à
  // pesquisadora que a edição está guardada neste navegador. Uma resposta tirada
  // do estado em memória diria "sim" também quando o debounce ainda não gravou,
  // quando a quota estourou ou quando o slot foi descartado pela faixa — os três
  // casos em que a frase seria falsa. Chame depois de `flushAll()`.
  hasStoredDraft(docId: string): boolean;
  recovery: CodingDraftRecovery;
  // Instante (ms) em que `recovery` chegou: a faixa mede dele a idade do
  // rascunho. Medida do mount da página, a idade de um documento aberto horas
  // depois saía como "agora há pouco".
  recoveryAt: number;
  // `false` quando esta aba não está conseguindo manter a cópia local — seja
  // porque o storage não responde (janela anônima, quota estourada) ou porque o
  // slot pertence a outra aba. Um sinal só: a conclusão para a pesquisadora é a
  // mesma nos dois casos, e é ela que a faixa comunica.
  storageAvailable: boolean;
  // Rascunhos que a limpeza apagou e a pesquisadora ainda não viu avisados.
  removedDraftCount: number;
  dismissRemovedDrafts(): void;
}

export interface UseCodingDraftsParams {
  projectId: string;
  // O membro DONO da escrita (`ownMemberUserId`), nunca o observado sob
  // impersonação — ver o comentário de `CodingDraftScope`.
  userId: string;
  // `false` sob impersonação ou rodada anterior: a tela é read-only e gravar
  // rascunho ali depositaria trabalho num slot que ninguém vai enviar.
  enabled: boolean;
  fields: PydanticField[];
}

type StorageWrite = "written" | "blocked" | "unavailable";

function scopeFor(
  params: { userId: string; projectId: string },
  documentId: string,
): CodingDraftScope {
  return { userId: params.userId, projectId: params.projectId, documentId };
}

// Devolve o que há de aplicável no slot. Um envelope ilegível, de formato
// antigo ou cuja identidade embutida discorde da chave é indistinguível de slot
// vazio PARA QUEM VAI OFERECER: em todos esses casos não há conteúdo que se
// possa aplicar com segurança. Quem trata cada caso de forma diferente é o CAS
// (`writeSlotIfTokenMatches`, que cede o slot ao `newer-format`) e o GC
// (`classifyForGc`) — ali a distinção muda a decisão, aqui não mudaria.
function readSlot(scope: CodingDraftScope): {
  available: boolean;
  envelope: CodingDraftEnvelope | null;
  unreadable: boolean;
} {
  if (typeof window === "undefined") {
    return { available: false, envelope: null, unreadable: false };
  }
  try {
    const raw = window.localStorage.getItem(codingDraftStorageKey(scope));
    const read = readCodingDraft(raw);
    // Segunda barreira: a chave disse que é deste documento, o conteúdo precisa
    // concordar. Discordância vira "sem rascunho", nunca aplicação cruzada — ver
    // `envelopeMatchesScope`.
    if (read.kind === "draft" && envelopeMatchesScope(read.draft, scope)) {
      return { available: true, envelope: read.draft, unreadable: false };
    }
    return {
      available: true,
      envelope: null,
      unreadable: raw !== null && read.kind !== "newer-format",
    };
  } catch {
    return { available: false, envelope: null, unreadable: false };
  }
}

function writeSlotIfTokenMatches(
  scope: CodingDraftScope,
  envelope: CodingDraftEnvelope,
  expectedToken: string | null,
): StorageWrite {
  if (typeof window === "undefined") return "unavailable";
  try {
    const key = codingDraftStorageKey(scope);
    const stored = readCodingDraft(window.localStorage.getItem(key));
    // Envelope que este build não sabe ler pertence a uma aba mais nova;
    // sobrescrevê-lo apagaria trabalho irrecuperável.
    if (stored.kind === "newer-format") return "blocked";
    // Só um rascunho legível DESTE documento é trabalho de outra aba. O resto não
    // tem quem o defenda: formato antigo ou identidade que discorda da chave é
    // lixo nosso, e slot vazio é de quem chegar — inclusive o que outra aba
    // esvaziou ao enviar, que de outro modo barraria esta até o fim da sessão.
    const takenByOther =
      stored.kind === "draft" &&
      envelopeMatchesScope(stored.draft, scope) &&
      stored.draft.writeToken !== expectedToken;
    if (takenByOther) return "blocked";
    window.localStorage.setItem(key, JSON.stringify(envelope));
    return "written";
  } catch {
    return "unavailable";
  }
}

function deleteSlotIfTokenMatches(
  scope: CodingDraftScope,
  writeToken: string | null,
): boolean {
  if (!writeToken || typeof window === "undefined") return false;
  try {
    const key = codingDraftStorageKey(scope);
    const stored = readCodingDraft(window.localStorage.getItem(key));
    if (stored.kind !== "draft" || stored.draft.writeToken !== writeToken) return false;
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// Destino de uma chave na varredura do GC. Separado do loop porque é a regra
// que precisa ser lida com atenção: cada veredito que preserva protege trabalho
// de alguém.
//
// `keep` carrega o `updatedAt` que a classificação já leu. Sem ele, o loop
// refazia `getItem` + `JSON.parse` + validação para todo slot sobrevivente: dois
// parses por chave, até `MAX_DRAFTS_PER_USER` deles na primeira abertura.
//
// `keep-foreign` é o envelope de formato maior, e está separado de `keep` porque
// a diferença entre os dois é política, não detalhe: ele é preservado e NÃO
// conta para o teto. Contá-lo deixaria uma aba mais nova empurrar rascunhos
// nossos para fora por eviction. Isso já valia antes — o envelope caía fora dos
// sobreviventes porque `parseCodingDraft` não sabe lê-lo —, mas valia por
// acidente do parse; aqui a regra está dita.
type GcVerdict =
  | { kind: "drop" }
  | { kind: "keep"; updatedAt: number }
  | { kind: "keep-foreign" };

function classifyForGc(key: string, now: number): GcVerdict {
  const read = readCodingDraft(window.localStorage.getItem(key));
  // Envelope de formato maior é de uma aba que sabe mais: apagá-lo destruiria
  // trabalho que não temos como recuperar.
  if (read.kind === "newer-format") return { kind: "keep-foreign" };
  // Ilegível ou de formato antigo: não há como aplicar o conteúdo, e mantê-lo
  // ocuparia quota para sempre — sai do slot como qualquer outro lixo.
  if (read.kind !== "draft") return { kind: "drop" };

  const embedded = codingDraftStorageKey({
    userId: read.draft.userId,
    projectId: read.draft.projectId,
    documentId: read.draft.documentId,
  });
  // Identidade embutida discorda da chave: não dá para saber a que documento o
  // conteúdo pertence, e aplicar no errado seria pior do que descartar.
  if (key !== embedded) return { kind: "drop" };
  if (now - read.draft.updatedAt > DRAFT_TTL_MS) return { kind: "drop" };
  return { kind: "keep", updatedAt: read.draft.updatedAt };
}

// Varredura escopada ao prefixo do PRÓPRIO usuário, uma vez por mount. Separa
// os slots em sobreviventes e condenados, e fica fora de
// `collectCodingDraftGarbage` para que a coleta (decidir) e o descarte (agir)
// sejam legíveis um de cada vez. Nunca condena chave de outro usuário (numa
// máquina compartilhada isso seria apagar trabalho de um colega), nem envelope
// de formato maior (é de uma aba que sabe mais), nem o documento aberto.
function sweepOwnKeys(
  userId: string,
  now: number,
  keepKey: string | null,
): {
  survivors: Array<{ key: string; updatedAt: number }>;
  doomed: string[];
  // O slot do documento aberto EXISTE no storage? Sai daqui, e não de uma
  // suposição de quem faz a conta do teto, porque este loop é o único ponto que
  // de fato olha as chaves. Enquanto o total era recomposto lá fora como
  // "sobreviventes + 1 se há documento aberto", o `+1` contava um slot que
  // muitas vezes não existia — a primeira abertura, antes de qualquer tecla, é
  // exatamente quando o GC roda — e o teto evictava um rascunho válido a mais.
  //
  // Ocupação aqui é de QUOTA, não de envelope legível: o slot do documento
  // aberto conta mesmo guardando lixo ou formato maior, porque ocupa espaço e
  // nunca será evictado. É a exceção deliberada à isenção que `keep-foreign`
  // recebe nos demais documentos — lá o envelope pode sair pela mão da aba que
  // o escreveu, aqui não sai por mão nenhuma.
  openSlotTaken: boolean;
} {
  const prefix = codingDraftUserPrefix(userId);
  const survivors: Array<{ key: string; updatedAt: number }> = [];
  const doomed: string[] = [];
  let openSlotTaken = false;

  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i);
    // Fora do prefixo do próprio usuário, o GC não toca: numa máquina
    // compartilhada isso seria apagar trabalho de um colega.
    if (!key || !key.startsWith(prefix)) continue;
    // O documento aberto na tela nunca é evictado, mas ocupa um slot.
    if (key === keepKey) {
      openSlotTaken = true;
      continue;
    }

    const verdict = classifyForGc(key, now);
    if (verdict.kind === "keep") {
      survivors.push({ key, updatedAt: verdict.updatedAt });
      continue;
    }
    // Formato maior fica onde está e fora da contagem do teto — ver `GcVerdict`.
    if (verdict.kind === "keep-foreign") continue;
    doomed.push(key);
  }
  return { survivors, doomed, openSlotTaken };
}

// Devolve quantos rascunhos apagou.
function collectCodingDraftGarbage(
  userId: string,
  now: number,
  keepKey: string | null,
): number {
  if (typeof window === "undefined") return 0;
  let removed = 0;
  try {
    const { survivors, doomed, openSlotTaken } = sweepOwnKeys(userId, now, keepKey);

    // Teto: acima dele, sai o mais antigo primeiro. O documento aberto entra na
    // conta quando de fato ocupa um slot, nunca por ser o documento aberto.
    const overflow = survivors.length + (openSlotTaken ? 1 : 0) - MAX_DRAFTS_PER_USER;
    if (overflow > 0) {
      survivors
        .toSorted((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, overflow)
        .forEach((entry) => doomed.push(entry.key));
    }

    for (const key of doomed) {
      window.localStorage.removeItem(key);
      removed += 1;
    }
  } catch {
    // Storage indisponível: o GC é best-effort e nunca deve derrubar a tela.
  }
  return removed;
}

// Sessão de rascunho: a máquina de estados por documento (debounce, posse do
// slot, descarte, abertura) fora do React.
//
// Extraída do hook porque ali ela era uma função de ~290 linhas com 20 hooks: o
// gate de complexidade a barrou, e a decomposição é a correção certa — nada aqui
// depende de render, só de eventos. O React fica com o que é dele (o estado que
// a faixa consome e os listeners de saída), e esta camada vira testável sem
// montar componente.
//
// Os `on*` são callbacks de notificação: a sessão não conhece `setState`.
export interface CodingDraftSessionCallbacks {
  onRecovery(recovery: CodingDraftRecovery): void;
  onStorageAvailable(available: boolean): void;
  onDraftsRemoved(count: number): void;
}

export interface CodingDraftSession
  extends Pick<
    CodingDraftsApi,
    | "recordDraft"
    | "restoreDraft"
    | "discardDraft"
    | "submitConfirmed"
    | "openDocument"
    | "flushAll"
    | "hasStoredDraft"
  > {
  configure(keyParts: { projectId: string; userId: string; enabled: boolean }, fields: PydanticField[]): void;
}

const EMPTY_SNAPSHOT: CodingSnapshot = { answers: {}, notes: "" };

// Estado mutável de uma sessão. Passado explicitamente às funções abaixo, que
// vivem no topo do módulo em vez de fechadas dentro da factory: uma factory com
// tudo dentro virava uma função de ~230 linhas, e o gate de complexidade a
// barrava. Como efeito colateral, cada operação fica legível isoladamente.
interface SessionState {
  states: Map<string, DocDraftState>;
  timers: Map<string, number>;
  keyParts: { projectId: string; userId: string; enabled: boolean };
  fields: PydanticField[];
  // Último documento aberto: o GC nunca evicta o slot dele.
  openDocId: string | null;
  // Distingue "nunca abriu" de "abriu o documento null": sem isto, a primeira
  // chamada com `null` cairia no guard de idempotência e o GC nunca rodaria.
  openedOnce: boolean;
}

// O que esta aba quer guardar do documento já está no slot? Falso enquanto o
// debounce corre e depois de uma escrita que falhou.
function isStored({ writeToken, persistedToken }: DocDraftState): boolean {
  return writeToken === persistedToken;
}

// O que o slot deste documento deve conter agora: o que está na tela mais o que
// só o envelope guarda. Sem edição na tela, a idade continua a do que sobrou —
// reenviar o formulário não rejuvenesce um rascunho que ninguém tocou.
function contentOf(state: DocDraftState): CodingDraftContent {
  const { base, draft, held } = state;
  return {
    ...withHeldDraft({ base, draft: draft ?? base }, held),
    updatedAt: draft || !held ? Date.now() : held.updatedAt,
  };
}

function persist(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string,
  token: string,
): void {
  const { projectId, userId, enabled } = st.keyParts;
  if (!enabled) return;
  const state = st.states.get(docId);
  // Timer atrasado não grava conteúdo velho: o token precisa ainda ser o
  // corrente. É por isso que o debounce é indexado pelo token, não por contador.
  if (!state || state.writeToken !== token) return;

  const scope = scopeFor({ projectId, userId }, docId);
  const envelope: CodingDraftEnvelope = {
    formatVersion: CODING_DRAFT_FORMAT_VERSION,
    writeToken: token,
    userId,
    projectId,
    documentId: docId,
    ...contentOf(state),
  };

  let outcome = writeSlotIfTokenMatches(scope, envelope, state.persistedToken);
  if (outcome === "unavailable") {
    // Evicção de emergência: quota estourada é recuperável se houver rascunho
    // velho nosso ocupando espaço. Só depois de tentar é que se desiste.
    const freed = collectCodingDraftGarbage(userId, Date.now(), codingDraftStorageKey(scope));
    if (freed > 0) {
      cb.onDraftsRemoved(freed);
      outcome = writeSlotIfTokenMatches(scope, envelope, state.persistedToken);
    }
  }

  if (outcome === "written") {
    st.states.set(docId, { ...state, persistedToken: token });
    cb.onStorageAvailable(true);
    return;
  }
  // Falha NÃO avança `persistedToken`: a próxima edição tenta de novo. Avançá-lo
  // faria a aba colidir com o próprio lixo e nunca mais gravar na sessão.
  //
  // `blocked` avisa junto com `unavailable`, e não em silêncio: o slot pertence
  // a outra aba (ou a um formato que este build não sabe ler), então ESTA aba
  // não está mantendo cópia local nenhuma. Reportar só a quota deixaria a
  // segunda aba aberta no mesmo documento sem rede e sem aviso — a mesma classe
  // de mentira que o indicador de "não enviado" existe para eliminar.
  cb.onStorageAvailable(false);
}

function scheduleWrite(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string,
): void {
  cancelWrite(st, docId);
  st.timers.set(
    docId,
    window.setTimeout(() => flushDoc(st, cb, docId), DRAFT_DEBOUNCE_MS),
  );
}

function cancelWrite(st: SessionState, docId: string): boolean {
  window.clearTimeout(st.timers.get(docId));
  return st.timers.delete(docId);
}

// Grava já o que o debounce ainda devia a este documento.
function flushDoc(st: SessionState, cb: CodingDraftSessionCallbacks, docId: string): void {
  if (!cancelWrite(st, docId)) return;
  const token = st.states.get(docId)?.writeToken;
  if (token) persist(st, cb, docId, token);
}

// Registra a oferta do documento e a leva à faixa. Só a do documento ABERTO
// chega à tela: um envio que termina depois de a pesquisadora navegar trocaria a
// oferta do documento novo pela do antigo.
function announce(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string,
  recovery: CodingDraftRecovery,
): void {
  const state = st.states.get(docId);
  if (state) st.states.set(docId, { ...state, recovery });
  if (docId === st.openDocId) cb.onRecovery(recovery);
}

function dropSlot(st: SessionState, docId: string, nextBase?: CodingSnapshot): void {
  const { projectId, userId } = st.keyParts;
  const state = st.states.get(docId);
  cancelWrite(st, docId);
  const scope = scopeFor({ projectId, userId }, docId);
  // Só pelo `persistedToken` — "o que esta aba gravou ou observou ao abrir". Ler
  // o token do slot aqui apagaria o rascunho que outra aba gravou depois.
  deleteSlotIfTokenMatches(scope, state?.persistedToken ?? null);
  st.states.set(docId, emptyDocState(nextBase ?? state?.base ?? EMPTY_SNAPSHOT));
}

function recordDraftIn(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string,
  draft: CodingSnapshot,
): void {
  if (!st.keyParts.enabled) return;
  const previous = st.states.get(docId);
  // Sem baseline registrado não há como decidir o que é edição. Isso só ocorre
  // para um documento que nunca foi aberto — não há caminho de UI que edite um
  // documento fechado, e trocar de rodada remonta a tela —, e inventar um baseline
  // vazio gravaria o formulário inteiro como se fosse rascunho.
  if (!previous) return;

  const next = { ...previous, draft, writeToken: makeId("cdraft") };
  // Voltar ao baseline não é "rascunho vazio", é ausência de rascunho: manter o
  // envelope faria a faixa oferecer, na próxima abertura, um rascunho idêntico
  // ao que o servidor já tem.
  if (classifyCodingDraft(contentOf(next), previous.base, st.fields).kind === "redundant") {
    dropSlot(st, docId, previous.base);
    return;
  }
  st.states.set(docId, next);
  scheduleWrite(st, cb, docId);
}

// GC da primeira abertura. Roda aqui, e não num efeito de mount, porque é neste
// ponto que se sabe qual slot preservar: antes disso `keepKey` seria nulo e o
// rascunho do documento na tela entraria na varredura — expirado ou acima do
// teto, seria apagado debaixo da pesquisadora.
function runFirstOpenGc(st: SessionState, cb: CodingDraftSessionCallbacks, docId: string | null): void {
  const { projectId, userId, enabled } = st.keyParts;
  if (!enabled) return;
  const keep = docId ? codingDraftStorageKey(scopeFor({ projectId, userId }, docId)) : null;
  const removed = collectCodingDraftGarbage(userId, Date.now(), keep);
  if (removed > 0) cb.onDraftsRemoved(removed);
}

function emptyDocState(base: CodingSnapshot): DocDraftState {
  return {
    base,
    draft: null,
    held: null,
    recovery: { kind: "none" },
    writeToken: null,
    persistedToken: null,
  };
}

// Slot do documento aberto que este build não sabe usar: sai como o GC já faz
// com os dos outros documentos, e conta no mesmo aviso.
function removeUnreadableSlot(cb: CodingDraftSessionCallbacks, scope: CodingDraftScope): void {
  try {
    window.localStorage.removeItem(codingDraftStorageKey(scope));
    cb.onDraftsRemoved(1);
  } catch {
    // Storage indisponível: `readSlot` já respondeu por isso.
  }
}

// De onde sai a oferta de um documento que abre com o que veio do servidor. O que a
// última escrita não conseguiu gravar só existe na memória, e o formulário que o
// mostrava já foi desmontado: nesse caso sai dela, e não do slot.
function draftSource(
  cb: CodingDraftSessionCallbacks,
  scope: CodingDraftScope,
  previous: DocDraftState | undefined,
): Pick<DocDraftState, "writeToken" | "persistedToken"> & { content: CodingDraftContent | null } {
  const slot = readSlot(scope);
  if (slot.unreadable) removeUnreadableSlot(cb, scope);
  if (previous && !isStored(previous)) {
    cb.onStorageAvailable(false);
    // Os dois tokens seguem diferentes: enquanto não for gravado, o conteúdo
    // continua saindo da memória, em quantas voltas ao documento houver.
    const { writeToken, persistedToken } = previous;
    return { content: contentOf(previous), writeToken, persistedToken };
  }
  cb.onStorageAvailable(slot.available);
  const token = slot.envelope?.writeToken ?? null;
  return { content: slot.envelope, writeToken: token, persistedToken: token };
}

// Estabelece o baseline do documento e oferece o que há guardado dele.
function offerDraft(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  scope: CodingDraftScope,
  baseline: CodingSnapshot,
): void {
  const docId = scope.documentId;
  const { content, writeToken, persistedToken } = draftSource(cb, scope, st.states.get(docId));
  const opened: DocDraftState = {
    ...emptyDocState(baseline),
    held: content && { ...content, shown: baseline },
    // Assume a posse do envelope que ACABAMOS de observar: a faixa OFERECE sem
    // bloquear o formulário, e sem a posse a primeira tecla de quem segue
    // digitando falharia o compare-and-swap contra o próprio envelope ofertado.
    //
    // Isto NÃO afrouxa a proteção entre abas: o token adotado é o valor lido, não
    // um curinga. Se outra aba escrever depois desta leitura, o token deixa de
    // bater e a escrita volta a ser barrada — o contrato do CAS continua de pé.
    writeToken,
    persistedToken,
  };
  // Classifica o que "Retomar" aplicaria, e não o envelope cru: ele só repõe o que
  // a pesquisadora mudou, então o que o servidor gravou depois em outra pergunta
  // não é sobrescrito nem conta como diferença.
  const recovery = classifyCodingDraft(content && contentOf(opened), baseline, st.fields);
  if (!content || recovery.kind === "redundant") {
    // Repete o servidor: some do caminho em vez de virar ruído recorrente. A
    // sessão não guarda o token do slot apagado: ele não é mais nosso.
    deleteSlotIfTokenMatches(scope, persistedToken);
    st.states.set(docId, emptyDocState(baseline));
    cb.onRecovery({ kind: "none" });
    return;
  }

  st.states.set(docId, opened);
  announce(st, cb, docId, recovery);
}

// O servidor mudou com o documento aberto e sem edição. A tela passou a mostrar o que
// chegou, e o baseline precisa ir junto: com o antigo, a oferta pendente contaria
// como respondida, e voltar ao valor antigo, como nada a enviar.
function serverMoved(st: SessionState, docId: string | null, remote: CodingSnapshot | null): boolean {
  const state = docId && st.states.get(docId);
  if (!state || state.draft || !remote) return false;
  return diffCodingSnapshots(state.base, remote, st.fields).length > 0;
}

// Abrir estabelece o baseline do documento — a sessão é dona única dele a partir
// daqui — e decide o que a faixa oferece.
function openDocumentIn(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string | null,
  remote: CodingSnapshot | null,
  formKeepsEdits: boolean,
): void {
  const { projectId, userId, enabled } = st.keyParts;
  // Idempotente por documento: reabrir o mesmo id não reclassifica, senão cada
  // revalidação do RSC ressuscitaria uma oferta recém-descartada.
  if (st.openedOnce && st.openDocId === docId && !serverMoved(st, docId, remote)) return;
  const firstOpen = !st.openedOnce;
  st.openedOnce = true;
  st.openDocId = docId;

  if (firstOpen) runFirstOpenGc(st, cb, docId);

  if (!enabled || !docId) {
    cb.onRecovery({ kind: "none" });
    return;
  }

  flushDoc(st, cb, docId);
  const previous = st.states.get(docId);
  if (formKeepsEdits && previous?.draft) {
    // As edições desta sessão continuam no formulário: nem o baseline nem a
    // posse do slot mudam, e oferecer de volta o que está na tela seria ruído.
    cb.onStorageAvailable(isStored(previous));
    cb.onRecovery(previous.recovery);
    return;
  }

  offerDraft(st, cb, scopeFor({ projectId, userId }, docId), remote ?? EMPTY_SNAPSHOT);
}

// O servidor confirmou a escrita do que estava na tela. O que foi enviado deixa
// de ser rascunho, mesmo que o documento siga pendente por obrigatória em
// aberto: manter deixaria o indicador de "não enviado" aceso sobre trabalho que
// FOI enviado. O que a tela não mostrava não foi enviado, e continua no slot.
//
// O baseline é rebaseado para o que foi gravado — sem isso, a próxima tecla
// criaria um rascunho cujo `base` é o seed stale do RSC, e reabrir o documento
// depois acusaria "o documento foi salvo depois" contra uma escrita nossa.
function submitConfirmedIn(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string,
  saved: CodingSnapshot,
): boolean {
  const previous = st.states.get(docId);
  if (previous?.held) {
    const sent = { ...previous, base: saved, draft: null };
    const rest = contentOf(sent);
    const recovery = classifyCodingDraft(rest, saved, st.fields);
    if (recovery.kind !== "redundant") {
      cancelWrite(st, docId);
      const token = makeId("cdraft");
      st.states.set(docId, { ...sent, held: { ...rest, shown: saved }, writeToken: token });
      persist(st, cb, docId, token);
      announce(st, cb, docId, recovery);
      return true;
    }
  }
  dropSlot(st, docId, saved);
  announce(st, cb, docId, { kind: "none" });
  return false;
}

function restoreDraftIn(
  st: SessionState,
  cb: CodingDraftSessionCallbacks,
  docId: string,
): CodingSnapshot | null {
  // Sai do que foi OFERECIDO, e não de uma nova leitura do slot: outra aba pode
  // tê-lo trocado ou apagado, e a escrita do que foi digitado com a oferta de pé
  // pode ter falhado. Nos dois casos reler perderia trabalho.
  const state = st.states.get(docId);
  if (!state?.held) return null;
  const content = contentOf(state);
  const offer = classifyCodingDraft(content, state.base, st.fields);
  if (offer.kind !== "resumable" && offer.kind !== "diverged") {
    // O schema mudou com a faixa na tela e não há mais o que retomar.
    announce(st, cb, docId, offer);
    return null;
  }
  const { draft: shown, unplaced } = offer;
  // Retomar não é enviar: o conteúdo segue no slot, e a posse dele não muda. Nem
  // o baseline, que é o que o servidor tem: com o de quando o rascunho nasceu,
  // voltar àquele valor passaria por "nada a enviar" e apagaria a cópia.
  st.states.set(docId, {
    ...emptyDocState(state.base),
    draft: shown,
    held: { ...content, shown },
    writeToken: makeId("cdraft"),
    persistedToken: state.persistedToken,
  });
  scheduleWrite(st, cb, docId);
  announce(st, cb, docId, unplaced.length > 0 ? { kind: "orphaned", unplaced } : { kind: "none" });
  return shown;
}

// Descarta o que a faixa mostra — a oferta ou as respostas que não couberam —, e
// só isso: o que foi digitado depois continua com cópia local.
function discardDraftIn(st: SessionState, cb: CodingDraftSessionCallbacks, docId: string): boolean {
  const state = st.states.get(docId);
  if (state?.draft) {
    st.states.set(docId, { ...state, held: null });
    recordDraftIn(st, cb, docId, state.draft);
  } else {
    dropSlot(st, docId);
  }
  announce(st, cb, docId, { kind: "none" });
  return Boolean(st.states.get(docId)?.draft);
}

export function createCodingDraftSession(
  cb: CodingDraftSessionCallbacks,
): CodingDraftSession {
  const st: SessionState = {
    states: new Map(),
    timers: new Map(),
    keyParts: { projectId: "", userId: "", enabled: false },
    fields: [],
    openDocId: null,
    openedOnce: false,
  };

  return {
    configure(keyParts, fields) {
      st.keyParts = keyParts;
      st.fields = fields;
    },
    recordDraft: (docId, draft) => recordDraftIn(st, cb, docId, draft),
    openDocument: (docId, remote, formKeepsEdits) =>
      openDocumentIn(st, cb, docId, remote, formKeepsEdits),
    restoreDraft: (docId) => restoreDraftIn(st, cb, docId),
    discardDraft: (docId) => discardDraftIn(st, cb, docId),
    submitConfirmed: (docId, saved) => submitConfirmedIn(st, cb, docId, saved),
    flushAll() {
      for (const docId of [...st.timers.keys()]) flushDoc(st, cb, docId);
    },
    hasStoredDraft(docId) {
      const { projectId, userId } = st.keyParts;
      // `projectId`/`userId` vazios só ocorrem antes do primeiro `configure`,
      // quando não pode haver rascunho desta sessão: `readSlot` devolveria o
      // slot de uma chave que ninguém escreve, então a resposta é `false` por
      // construção — mas ser explícito evita depender desse acidente.
      if (!projectId || !userId) return false;
      // Há edição que a última escrita não levou: o slot pode até existir, com a
      // oferta antiga ou o trabalho de outra aba, mas não com ela.
      const state = st.states.get(docId);
      if (state && !isStored(state)) return false;
      return readSlot(scopeFor({ projectId, userId }, docId)).envelope !== null;
    },
  };
}
