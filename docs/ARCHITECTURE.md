# Arquitetura em camadas

O repositório organiza módulos em camadas ordenadas onde **toda dependência aponta em uma única direção (de cima para baixo)**. Camadas nunca invertem; quando um módulo inferior parece "precisar" de algo de cima, o caminho é extrair o tipo ou a regra pura para a base, e não abrir exceção de import.

A intenção e o roteiro vivem aqui; a definição executável das zonas e camadas vive nos arquivos de gate do CI.

## Camadas atuais (travadas no CI)

### Frontend (`frontend/src/`)

Enforced por dois gates complementares:
1. **`fallow` (`frontend/.fallowrc.jsonc`)** — `boundaries` + `"boundary-violation": "error"` (roda no pre-push via `fallow-audit`, no CI e no canário `frontend/src/tooling/__tests__/fallow-severity-canary.test.ts`). Controla todas as dependências internas entre camadas e isola features irmãs de `components/`.
2. **ESLint (`frontend/eslint-rules/pure-lib-domain.mjs`)** — regra `architecture/pure-lib-domain` em `frontend/eslint.config.mjs` (roda no `npm run lint`, no `lint-types` de pre-push e no CI). Controla dependências externas e globais de navegador na camada de domínio puro (`src/lib/`).

```
app/                    (rotas RSC, layouts, app/api)
  ↓
components/<feature>/   (telas; uma feature não importa a outra)
  ↓
components/shared/      (o que duas ou mais features usam)
  ↓
components/ui/          (primitivas shadcn)
  ↓
hooks/                  (estado de cliente e chamadas a Server Actions)
  ↓
actions/                (Server Actions "use server")
  ↓            ↘
lib/server/     lib/browser/    (serviços server-only com I/O  |  helpers de DOM/Web Storage)
  ↓                ↓
lib/supabase/      |            (clientes Supabase e auth/Clerk — zona `lib-infra`)
lib/auth/          |
  ↓                ↓
lib/ (raiz)                     (domínio puro: tipos, parsers, regras — sem I/O, framework ou DOM)
```

Regras e zonas efetivas:
- Nenhuma camada pode importar de uma camada acima (ex.: `lib` não importa `actions` nem `components`; `hooks` não importa `components`; `components` não importa `app`).
- `tests` (`src/**/__tests__/**`, `src/**/*.test.{ts,tsx}`): pode importar qualquer camada para testar contratos; nenhuma camada produtiva pode importar de `tests`.
- `app`: pode importar `components`, `shared`, `ui`, `hooks`, `actions`, `lib-server`, `lib-infra`, `lib-browser`, `lib`.
- `components/<feature>` (`autoDiscover: ["src/components/"]`): cada subpasta fora de `shared` e `ui` é uma feature isolada, inclusive as que forem criadas depois. Quando uma segunda feature precisar de um componente, ele sobe para `components/shared/`. `shared` não importa feature. Os diálogos de edição e sugestão de pergunta, com os editores de que são feitos, ficam em `components/shared/field-editor/`: a aba Schema, Comentários, LLM Insights e Comparação usam os mesmos.
- `components`, `shared`, `ui` e `hooks`: podem importar `lib-browser` e `lib`, nunca `lib-server` nem `lib-infra`.
- `actions`: pode importar `lib-server`, `lib-infra`, `lib` (nunca `lib-browser`).
- `lib-server` (`src/lib/server/**`): pode importar `lib-infra`, `lib`.
- `lib-infra` (`src/lib/supabase/**`, `src/lib/auth/**`): pode importar apenas `lib`. Agrupa Supabase e Auth na mesma zona porque `lib/supabase/server.ts` lê metadata de `lib/auth/clerk-supabase-uid.ts` enquanto `lib/auth/` consome os clientes Supabase.
- `lib-browser` (`src/lib/browser/**`): pode importar apenas `lib`.
- `lib` (demais arquivos de `src/lib/**`): não importa nenhuma outra zona interna, e o ESLint (`architecture/pure-lib-domain`) impede imports de `@supabase/*`, `next/*`, `@clerk/*`, `react`, `react-dom`, `sonner`, `server-only` e acessos a globais de DOM (`window`, `document`, `localStorage`, `sessionStorage`, `navigator`, `indexedDB`, `FileReader`, `requestAnimationFrame`, `HTMLElement`, `DOMParser`; apenas `typeof window` é permitido para checagem de ambiente).
- A fronteira de segurança de `lib/supabase/admin.ts` continua garantida à parte por `frontend/src/lib/__tests__/supabase-admin-boundary.test.ts`.

### Backend (`backend/`)

Enforced por `backend/tests/test_architecture_layers.py` (roda no `backend-pytest`, pre-push e CI):

- **L0**: `config`, `services`, `services.schema_model`, `services.condition_evaluator` (sem dependência interna)
- **L1**: `services.supabase_client` (só depende de L0)
- **L2**: `services.llm_runner` (só depende de L0–L1)
- **L3**: `cli` (só depende de L0–L2)

Todo módulo produtivo novo em `backend/` precisa declarar sua camada em `MODULE_LAYERS`, e toda aresta interna exige `layer(destino) < layer(origem)` (sem inversão, sem lateralidade e sem ciclos).

## Hábito ao planejar mudanças

Antes de criar módulos novos ou mover lógica entre pastas:
1. Declare em qual camada cada arquivo novo entra e de quais camadas ele depende.
2. Se uma função ou tipo precisar ser compartilhado por camadas diferentes, coloque-o na camada mais baixa comum (em geral `frontend/src/lib/` para tipos/regras puras ou `components/shared/` para componentes compartilhados entre features) em vez de importar de cima.
