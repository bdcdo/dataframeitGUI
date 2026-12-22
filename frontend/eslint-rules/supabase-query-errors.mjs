// O supabase-js não rejeita a promise quando a query falha: devolve
// `{ data: null, error }`. Quem lê só o `data` (ou só o `count`) trata a falha
// como "não há nada". A definição de pronto está em docs/DATABASE.md, "Falha de
// leitura".
//
// A regra acompanha o resultado de cada query (`.from(...)`, `.rpc(...)`,
// `xQuery(...)` e os helpers de paginação) até onde ele é usado, e reprova
// quando o `error` não chega a ninguém:
// - `const { data } = await q`, também dentro de `Promise.all` e no parâmetro de
//   `.then(({ data }) => ...)`;
// - `const { data, error } = await q` sem uso do `error`;
// - `(await q).data`, e `const r = await q` de que só se lê `r.data`;
// - `await q;` solto, que é a escrita cuja falha ninguém vê.
//
// Passa quando o `error` é lido, quando o encadeamento tem `.throwOnError()` ou
// quando o resultado inteiro segue adiante: argumento de função
// (`rowsOrThrow("x", await q)`), propriedade de objeto ou valor devolvido.
//
// Degradar de propósito também passa, e não precisa de exceção: basta ler o
// `error` e registrá-lo, com o motivo no código. A análise é sintática e fecha
// na dúvida: forma de uso que ela não conhece é reprovada. Ela não confere o que
// se faz com o `error` lido, nem o resultado que uma função devolve inteiro.

import { PAGED_HELPERS, isInsidePagedHelper, isQueryBuilderCall, isTableRead, readChain, skipTransparent } from "./supabase-bounded-reads.mjs";

const ERROR_HANDLING_RULE = "require-error-handling";

// `writeIn` devolve o erro do lote que falhou junto com o que já gravou.
const RESULT_HELPERS = new Set([...PAGED_HELPERS, "writeIn"]);

const isPromiseAll = (node) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.object.name === "Promise" &&
  node.callee.property.name === "all";

// O valor sai inteiro dali: devolvido, guardado num objeto ou passado a uma função.
const HANDED_ON = new Set(["ReturnStatement", "ArrowFunctionExpression", "Property"]);
const isHandedOn = (value) =>
  HANDED_ON.has(value.parent.type) || (value.parent.type === "CallExpression" && value.parent.arguments.includes(value));

// O valor é um dos ramos de `a ? b : c` ou `a ?? b`, e a expressão passa a valer ele.
const isBranch = (value) =>
  (value.parent.type === "ConditionalExpression" || value.parent.type === "LogicalExpression") && value.parent.test !== value;

/** @type {import("eslint").Rule.RuleModule} */
const requireErrorHandling = {
  meta: {
    type: "problem",
    docs: {
      description: "Exige que o `error` de toda query do Supabase seja lido ou siga com o resultado.",
    },
    schema: [],
    messages: {
      errorDropped:
        "Falha da query vira \"não há nada\": o supabase-js não lança, devolve o `error`. Use rowsOrThrow/rowOrThrow (lib/supabase/fetch-all-paged.ts), trate o `error`, ou registre a falha e escreva por que a tela pode seguir sem o dado. Ver docs/DATABASE.md, \"Falha de leitura\".",
    },
  },
  create(context) {
    const { sourceCode } = context;

    // As leituras da variável que `identifier` declara ou menciona.
    function referencesOf(identifier) {
      let scope = sourceCode.getScope(identifier);
      while (scope && !scope.set.has(identifier.name)) scope = scope.upper;
      return (scope?.set.get(identifier.name).references ?? []).filter((ref) => ref.isRead()).map((ref) => ref.identifier);
    }

    // A query guardada em variável, declarada ali ou antes. `query = query.eq(...)`
    // é um uso da própria variável: `visiting` impede a volta em círculo.
    const visiting = new Set();
    function variableReadsError(target) {
      if (target.type !== "Identifier") return false;
      const uses = referencesOf(target);
      const pending = uses.filter((use) => !visiting.has(use));
      for (const use of pending) visiting.add(use);
      const read = uses.length > 0 && pending.every(queryReadsError);
      for (const use of pending) visiting.delete(use);
      return read;
    }

    // `pattern` recebe o resultado `{ data, error }` da query.
    function patternReadsError(pattern) {
      if (pattern?.type === "AssignmentPattern") return patternReadsError(pattern.left);
      if (pattern?.type === "ObjectPattern") {
        return pattern.properties.some((property) => {
          if (property.type === "RestElement") return true;
          if (property.key.name !== "error") return false;
          const target = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
          return target.type !== "Identifier" || referencesOf(target).length > 0;
        });
      }
      if (pattern?.type === "Identifier") return referencesOf(pattern).some(resultReadsError);
      return false;
    }

    // `node` vale o resultado `{ data, error }`.
    function resultReadsError(node) {
      const value = skipTransparent(node);
      const { parent } = value;
      if (isHandedOn(value) || parent.type === "ArrayExpression") return true;
      if (isBranch(value)) return resultReadsError(parent);
      if (parent.type === "VariableDeclarator") return patternReadsError(parent.id);
      return parent.type === "MemberExpression" && parent.object === value &&
        (parent.computed || parent.property.name === "error");
    }

    // O elemento `index` do array que `Promise.all([...])` resolve.
    function combinedReadsError(combinator, index) {
      const elementReadsError = (pattern) =>
        pattern?.type === "ArrayPattern" && patternReadsError(pattern.elements[index]);
      const { calls, top } = readChain(combinator);
      const then = calls.find(({ method }) => method === "then");
      if (then) return elementReadsError(then.args[0]?.params?.[0]);
      if (top.parent.type === "ReturnStatement") return true;
      if (top.parent.type !== "AwaitExpression") return false;
      const awaited = skipTransparent(top.parent);
      return awaited.parent.type === "VariableDeclarator" && elementReadsError(awaited.parent.id);
    }

    // `node` vale a promise (ou o builder) da query.
    function promiseReadsError(node) {
      const value = skipTransparent(node);
      const { parent } = value;
      if (isHandedOn(value)) return true;
      if (isBranch(value)) return promiseReadsError(parent);
      switch (parent.type) {
        case "AwaitExpression":
          return resultReadsError(parent);
        case "ArrayExpression": {
          const combinator = skipTransparent(parent).parent;
          return isPromiseAll(combinator) && combinedReadsError(combinator, parent.elements.indexOf(value));
        }
        case "VariableDeclarator":
          return variableReadsError(parent.id);
        case "AssignmentExpression":
          return parent.right === value && variableReadsError(parent.left);
        default:
          return false;
      }
    }

    function queryReadsError(node) {
      const { calls, top } = readChain(node);
      if (calls.some(({ method }) => method === "throwOnError")) return true;
      const then = calls.find(({ method }) => method === "then");
      if (then) {
        const [onFulfilled] = then.args;
        return onFulfilled?.params ? patternReadsError(onFulfilled.params[0]) : onFulfilled?.type === "Identifier";
      }
      return promiseReadsError(top);
    }

    function check(node) {
      if (isInsidePagedHelper(node) || queryReadsError(node)) return;
      context.report({ node, messageId: "errorDropped" });
    }

    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type === "Identifier") {
          if (RESULT_HELPERS.has(callee.name) || isQueryBuilderCall(callee.name)) check(node);
        } else if (callee.property?.name === "rpc" || (callee.property?.name === "from" && isTableRead(callee))) {
          check(node);
        }
      },
    };
  },
};

export { ERROR_HANDLING_RULE, requireErrorHandling };
