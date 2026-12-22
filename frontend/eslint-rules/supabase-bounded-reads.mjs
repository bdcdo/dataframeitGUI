// O PostgREST corta toda resposta em `max_rows` (1000, em supabase/config.toml)
// sem erro: a leitura que cresce passa a decidir ou exibir com dado cortado. A
// regra e a definição de pronto estão em docs/DATABASE.md, "Leitura acima de
// 1.000 linhas".
//
// Conferido no PostgREST 16.7 do Supabase local, com 1500 linhas: o corte vale
// para SELECT (também com `.limit(5000)`), para RPC que devolve linhas e para o
// embed para-muitos, e não vale para o retorno de INSERT/UPDATE/DELETE.
//
// Uma leitura `.from(...)` passa quando a própria expressão mostra que ela não
// cresce, ou quando é paginada. Não há lista de leituras isentas:
// - na função passada a fetchAllAfterId, fetchAllIn ou
//   fetchAllAfterDocumentField (lib/supabase/fetch-all-paged.ts);
// - `.single()`, `.maybeSingle()`, `.limit()` ou `.range()` no encadeamento, ou
//   `head: true` no select. `.limit(n)` ou `.range(a, b)` literal acima de 1000
//   linhas é reprovado: o servidor corta antes dele;
// - escrita (insert, update, upsert, delete), com ou sem `.select()`;
// - um registro ou um documento só: `.eq("id", ...)` ou `.eq("document_id", ...)`;
// - tabela de ROWS_PER_PERSON_OR_ROUND, em que a linha é uma pessoa, um projeto,
//   uma rodada ou um sorteio, e não um documento.
//
// Função que monta a query e a devolve para quem chama leva nome terminado em
// `Query`: a leitura de dentro passa, e a chamada `xQuery(...)` é que precisa
// cumprir a regra. RPC que devolve linhas do projeto leva o prefixo `read_` e
// só passa paginada ou com teto.
//
// A análise é sintática e fecha na dúvida: encadeamento guardado em variável
// (`const q = supabase.from(...)`) é reprovado fora do helper, porque o teto
// aplicado depois não se vê daqui. Ela não enxerga embed para-muitos acima de
// 1000 por linha, nem RPC de linhas sem o prefixo `read_`.

// O helper devolve o que já leu junto com o `error`. Desestruturar só o `data`
// é reprovado: a falha viraria lista curta.

const RULE_NAME = "require-bounded-read";

const MAX_ROWS = 1000;

const PAGED_HELPERS = new Set([
  "fetchAllAfterId",
  "fetchAllIn",
  "fetchAllAfterDocumentField",
]);

const WRITES = new Set(["insert", "update", "upsert", "delete"]);

const SINGLE_ENTITY_COLUMNS = new Set(["id", "document_id"]);

const ROWS_PER_PERSON_OR_ROUND = new Set([
  "assignment_batches",
  "clerk_user_mapping",
  "lottery_round_work_counts",
  "member_email_links",
  "profiles",
  "project_members",
  "projects",
  "rounds",
]);

const QUERY_BUILDER_NAME = /Query$/;
// `useXQuery` e `setQuery` não montam query do Supabase.
const HOOK_OR_SETTER = /^(use|set)/;
const ROWS_RPC_NAME = /^read_/;

// `Array.from(...)` e afins têm o mesmo nome de método.
const NATIVE_FROM = /^(Array|Buffer)$/;

const literalOf = (node) => (node?.type === "Literal" ? node.value : undefined);

// `as X`, `!` e parênteses não mudam a expressão.
const TRANSPARENT = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"]);

function skipTransparent(node) {
  let current = node;
  while (TRANSPARENT.has(current.parent?.type)) current = current.parent;
  return current;
}

// As chamadas encadeadas a partir de `root`, na ordem, e o nó do topo.
function readChain(root) {
  const calls = [];
  let top = skipTransparent(root);
  while (
    top.parent?.type === "MemberExpression" &&
    top.parent.object === top &&
    top.parent.parent?.type === "CallExpression" &&
    top.parent.parent.callee === top.parent
  ) {
    const call = top.parent.parent;
    calls.push({ method: top.parent.property.name, args: call.arguments });
    top = skipTransparent(call);
  }
  return { calls, top };
}

function hasHeadOption(options) {
  return (
    options?.type === "ObjectExpression" &&
    options.properties.some(
      (property) => property.key?.name === "head" && literalOf(property.value) === true,
    )
  );
}

// Quantas linhas um `.limit(n)` ou `.range(a, b)` literal pede. Em qualquer
// outro caso é NaN, que não passa de MAX_ROWS.
function literalCeiling({ method, args }) {
  if (method === "limit") return Number(literalOf(args[0]));
  if (method === "range") return Number(literalOf(args[1])) - Number(literalOf(args[0])) + 1;
  return NaN;
}

const isFunction = (node) =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

function isInsidePagedHelper(node) {
  for (let current = node; current.parent; current = current.parent) {
    const { parent } = current;
    if (parent.type === "CallExpression" && PAGED_HELPERS.has(parent.callee.name) && isFunction(current)) {
      return true;
    }
  }
  return false;
}

// `const { data } = await fetchAll...(...)`.
function dropsError(call) {
  const declarator = call.parent.type === "AwaitExpression" ? call.parent.parent : null;
  return (
    declarator?.type === "VariableDeclarator" &&
    declarator.id.type === "ObjectPattern" &&
    !declarator.id.properties.some((property) => property.key?.name === "error" || property.type === "RestElement")
  );
}

// A query é o valor devolvido por uma função `xQuery`.
function isReturnedByQueryBuilder(top) {
  const { parent } = top;
  const fn =
    parent.type === "ArrowFunctionExpression" && parent.body === top
      ? parent
      : parent.type === "ReturnStatement"
        ? enclosingFunction(parent)
        : null;
  if (!fn) return false;
  const name = fn.id?.name ?? (fn.parent.type === "VariableDeclarator" ? fn.parent.id.name : undefined);
  return QUERY_BUILDER_NAME.test(name ?? "");
}

function enclosingFunction(node) {
  let current = node;
  while (current && !isFunction(current)) current = current.parent;
  return current;
}

/** @type {import("eslint").Rule.RuleModule} */
const requireBoundedRead = {
  meta: {
    type: "problem",
    docs: {
      description: "Exige paginação ou teto visível em toda leitura do Supabase que pode passar de 1000 linhas.",
    },
    schema: [],
    messages: {
      errorDropped:
        "Falha na leitura vira lista curta: o helper devolve as linhas já lidas junto com o `error`. Use rowsOrThrow ou trate o `error`.",
      unbounded:
        "Leitura sem teto: o PostgREST corta em 1000 linhas, sem erro. Leia com fetchAllAfterId(() => supabase.from(...)...) de @/lib/supabase/fetch-all-paged (o select precisa de `id`), ou ponha o teto na própria expressão. Ver docs/DATABASE.md, \"Leitura acima de 1.000 linhas\".",
      ceilingAboveMaxRows:
        "`.limit()` ou `.range()` acima de 1000 linhas não adianta: o PostgREST corta em 1000 linhas, sem erro. Use fetchAllAfterId de @/lib/supabase/fetch-all-paged.",
    },
  },
  create(context) {
    function check(node, { alwaysSmall = false } = {}) {
      const { calls, top } = readChain(node);
      if (calls.some(({ method }) => WRITES.has(method))) return;
      if (isInsidePagedHelper(node)) return;

      if (calls.some((call) => literalCeiling(call) > MAX_ROWS)) {
        context.report({ node, messageId: "ceilingAboveMaxRows" });
        return;
      }
      const bounded =
        alwaysSmall ||
        calls.some(
          ({ method, args }) =>
            method === "single" ||
            method === "maybeSingle" ||
            method === "limit" ||
            method === "range" ||
            (method === "select" && hasHeadOption(args[1])) ||
            (method === "eq" && SINGLE_ENTITY_COLUMNS.has(literalOf(args[0]))),
        );
      if (bounded || isReturnedByQueryBuilder(top)) return;
      context.report({ node, messageId: "unbounded" });
    }

    function checkFunctionCall(node, name) {
      if (PAGED_HELPERS.has(name) && dropsError(node)) context.report({ node, messageId: "errorDropped" });
      if (QUERY_BUILDER_NAME.test(name) && !HOOK_OR_SETTER.test(name)) check(node);
    }

    // `storage.from(bucket)` não lê tabela.
    const readsTable = ({ object }) =>
      !NATIVE_FROM.test(object.name ?? "") && object.property?.name !== "storage";

    return {
      'CallExpression[callee.type="Identifier"]'(node) {
        checkFunctionCall(node, node.callee.name);
      },
      'CallExpression[callee.property.name="rpc"]'(node) {
        if (ROWS_RPC_NAME.test(literalOf(node.arguments[0]) ?? "")) check(node);
      },
      'CallExpression[callee.property.name="from"]'(node) {
        if (!readsTable(node.callee)) return;
        check(node, { alwaysSmall: ROWS_PER_PERSON_OR_ROUND.has(literalOf(node.arguments[0])) });
      },
    };
  },
};

export const supabaseBoundedReadsPlugin = {
  rules: {
    [RULE_NAME]: requireBoundedRead,
  },
};

export { RULE_NAME };
