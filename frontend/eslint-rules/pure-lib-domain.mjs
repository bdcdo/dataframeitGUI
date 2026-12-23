const RULE_NAME = "pure-lib-domain";

// Pacotes externos proibidos na camada de domínio puro (`src/lib/` fora de
// `supabase/`, `auth/`, `server/` e `browser/`). O `fallow` bloqueia imports
// internos entre zonas; esta regra fecha o outro lado: código em `src/lib/`
// puro não pode depender de runtime de framework, I/O de servidor, UI ou DOM.
const FORBIDDEN_PACKAGE_PREFIXES = [
  "@supabase",
  "next",
  "@clerk",
  "react",
  "react-dom",
  "sonner",
  "server-only",
];

const FORBIDDEN_DOM_GLOBALS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "indexedDB",
  "FileReader",
  "requestAnimationFrame",
  "HTMLElement",
  "DOMParser",
]);

function isForbiddenPackage(specifier) {
  return FORBIDDEN_PACKAGE_PREFIXES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
  );
}

function isTypeofWindow(identifier) {
  return (
    identifier.name === "window" &&
    identifier.parent?.type === "UnaryExpression" &&
    identifier.parent.operator === "typeof"
  );
}

function isShadowedInScope(scope, name) {
  let current = scope;
  while (current) {
    const variable = current.set.get(name);
    if (variable && variable.defs.length > 0) return true;
    current = current.upper;
  }
  return false;
}

const pureLibDomain = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Impede imports de framework/I/O/UI e globais de DOM na camada de domínio puro (src/lib/).",
    },
    schema: [],
    messages: {
      forbiddenImport:
        'Domínio puro em `src/lib/` não pode importar "{{specifier}}". Mova o código com I/O/framework para `src/lib/server/`, `src/lib/auth/`, `src/lib/supabase/` ou `src/lib/browser/`.',
      forbiddenDomGlobal:
        'Domínio puro em `src/lib/` não pode acessar o global de navegador `{{name}}`. Mova código dependente de DOM/Web Storage para `src/lib/browser/`.',
    },
  },
  create(context) {
    const reportedNodes = new Set();

    function reportDomGlobal(node, name) {
      if (reportedNodes.has(node)) return;
      reportedNodes.add(node);
      context.report({
        node,
        messageId: "forbiddenDomGlobal",
        data: { name },
      });
    }

    function checkSpecifier(node, source) {
      if (source?.type !== "Literal" || typeof source.value !== "string") {
        return;
      }
      if (isForbiddenPackage(source.value)) {
        context.report({
          node,
          messageId: "forbiddenImport",
          data: { specifier: source.value },
        });
      }
    }

    return {
      ImportDeclaration(node) {
        checkSpecifier(node, node.source);
      },
      ExportNamedDeclaration(node) {
        checkSpecifier(node, node.source);
      },
      ExportAllDeclaration(node) {
        checkSpecifier(node, node.source);
      },
      ImportExpression(node) {
        checkSpecifier(node, node.source);
      },
      TSTypeReference(node) {
        if (
          node.typeName.type === "Identifier" &&
          FORBIDDEN_DOM_GLOBALS.has(node.typeName.name)
        ) {
          const scope = context.sourceCode.getScope(node);
          if (!isShadowedInScope(scope, node.typeName.name)) {
            reportDomGlobal(node.typeName, node.typeName.name);
          }
        }
      },
      MemberExpression(node) {
        if (
          node.object.type === "Identifier" &&
          node.object.name === "globalThis" &&
          !node.computed &&
          node.property.type === "Identifier" &&
          FORBIDDEN_DOM_GLOBALS.has(node.property.name)
        ) {
          const scope = context.sourceCode.getScope(node);
          if (!isShadowedInScope(scope, "globalThis")) {
            reportDomGlobal(node.property, node.property.name);
          }
        }
      },
      "Program:exit"(program) {
        const globalScope = context.sourceCode.getScope(program);
        const globalRefs = [
          ...globalScope.through,
          ...globalScope.variables
            .filter(
              (variable) =>
                variable.defs.length === 0 &&
                FORBIDDEN_DOM_GLOBALS.has(variable.name),
            )
            .flatMap((variable) => variable.references),
        ];

        for (const ref of globalRefs) {
          const id = ref.identifier;
          if (!FORBIDDEN_DOM_GLOBALS.has(id.name)) continue;
          if (isTypeofWindow(id)) continue;
          reportDomGlobal(id, id.name);
        }
      },
    };
  },
};

export const pureLibDomainPlugin = {
  rules: {
    [RULE_NAME]: pureLibDomain,
  },
};

export { RULE_NAME };
