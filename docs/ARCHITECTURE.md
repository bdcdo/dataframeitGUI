# Arquitetura em camadas

O repositório organiza módulos em camadas ordenadas onde **toda dependência aponta em uma única direção (de cima para baixo)**. Camadas nunca invertem; quando um módulo inferior parece "precisar" de algo de cima, o caminho é extrair o tipo ou a regra pura para a base, e não abrir exceção de import.

A intenção e o roteiro vivem aqui; a definição executável das zonas e camadas vive nos arquivos de gate do CI.

## Camadas atuais (travadas no CI)

### Frontend (`frontend/src/`)

Enforced por `boundaries` + `"boundary-violation": "error"` em `frontend/.fallowrc.jsonc` (roda no pre-push via `fallow-audit`, no CI e no canário `frontend/src/tooling/__tests__/fallow-severity-canary.test.ts`):

```
app/          (rotas RSC, layouts, app/api)
  ↓
components/<feature>/   (telas; uma feature não importa a outra)
  ↓
components/shared/      (o que duas ou mais features usam)
  ↓
components/ui/          (primitivas shadcn)
  ↓
hooks/        (estado de cliente e chamadas a Server Actions)
  ↓
actions/      (Server Actions "use server")
  ↓
lib/          (domínio puro, tipos compartilhados, clientes Supabase e serviços)
```

Regras efetivas:
- Nenhuma camada pode importar de uma camada acima (ex.: `lib` não importa `actions` nem `components`; `hooks` não importa `components`; `components` não importa `app`).
- Cada subpasta de `components/`, fora `shared` e `ui`, é uma feature isolada, inclusive as que forem criadas depois. Quando uma segunda feature precisar de um componente, ele sobe para `components/shared/`. `shared` não importa feature.
- Os diálogos de edição e sugestão de pergunta, com os editores de que são feitos, ficam em `components/shared/field-editor/`: a aba Schema, Comentários, LLM Insights e Comparação usam os mesmos.
- Arquivos de teste (`**/__tests__/**`, `*.test.ts`, `*.test.tsx`) ficam numa zona própria (`tests`) que pode importar qualquer camada para testar contratos; nenhuma camada produtiva pode importar de `tests`.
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
2. Se uma função ou tipo precisar ser compartilhado por camadas diferentes, coloque-o na camada mais baixa comum (em geral `frontend/src/lib/` para tipos/regras puras) em vez de importar de cima.

## Próxima fase (planejada)

Separada da Fase 1 para evitar conflitos de rename/move com PRs e worktrees em andamento em `lib/`:

- **Fase 2 ([#1064](https://github.com/bdcdo/dataframeitGUI/issues/1064)) — Fatiar `frontend/src/lib/`:** separar código de domínio puro (sem I/O, framework ou DOM) de infra (`lib/supabase`, `auth`), serviços/queries `server-only` (`lib/server`) e helpers de browser/DOM (`lib/browser`), travando no `fallow` que domínio puro não importa Supabase, Next nem DOM.
