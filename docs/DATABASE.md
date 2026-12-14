# Database Schema

## Tabelas

### profiles
```sql
CREATE TABLE profiles (
  id          UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  first_name  TEXT,
  last_name   TEXT,
  created_at  TIMESTAMPTZ DEFAULT now()
);
```

### projects
```sql
CREATE TABLE projects (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  description     TEXT,
  created_by      UUID REFERENCES profiles(id),
  created_at      TIMESTAMPTZ DEFAULT now(),
  pydantic_code   TEXT,
  pydantic_hash   TEXT,
  pydantic_fields JSONB,
  prompt_template TEXT,
  llm_provider    TEXT DEFAULT 'google_genai',
  llm_model       TEXT DEFAULT 'gemini-3.8-flash',
  llm_kwargs      JSONB DEFAULT '{"thinking_level": "high", "include_justifications": true}',
  resolution_rule              TEXT DEFAULT 'majority',
  min_responses_for_comparison INTEGER DEFAULT 2,
  allow_researcher_review      BOOLEAN DEFAULT false
);
```

**pydantic_fields** formato:
```json
[
  {"name": "q1_1_tratamento_sus", "type": "single", "options": ["Sim", "Não"], "description": "1.1 - O parecer menciona tratamento pelo SUS?"},
  {"name": "q2_4_quais_agencias", "type": "multi", "options": ["FDA (EUA)", "EMA (União Europeia)"], "description": "2.4 - Quais agências?"},
  {"name": "q1_2_alternativa", "type": "text", "options": null, "description": "1.2 - Qual alternativa terapêutica?"}
]
```

### project_members
```sql
CREATE TABLE project_members (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID REFERENCES projects(id) ON DELETE CASCADE,
  user_id     UUID REFERENCES profiles(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('coordenador', 'pesquisador')),
  UNIQUE(project_id, user_id)
);
```

### documents
```sql
CREATE TABLE documents (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID REFERENCES projects(id) ON DELETE CASCADE,
  external_id TEXT,
  title       TEXT,
  text        TEXT NOT NULL,
  metadata    JSONB,
  created_at  TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX idx_documents_project ON documents(project_id);
```

### assignments
```sql
CREATE TABLE assignments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID REFERENCES projects(id) ON DELETE CASCADE,
  document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
  user_id     UUID REFERENCES profiles(id) ON DELETE CASCADE,
  status      TEXT DEFAULT 'pendente' CHECK (status IN ('pendente', 'em_andamento', 'concluido')),
  UNIQUE(document_id, user_id)
);
CREATE INDEX idx_assignments_user ON assignments(project_id, user_id);
```

### responses
```sql
CREATE TABLE responses (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
  document_id     UUID REFERENCES documents(id) ON DELETE CASCADE,
  respondent_id   UUID REFERENCES profiles(id),
  respondent_type TEXT NOT NULL CHECK (respondent_type IN ('humano', 'llm')),
  respondent_name TEXT,
  answers         JSONB NOT NULL,
  justifications  JSONB,
  is_latest      BOOLEAN DEFAULT true,
  pydantic_hash   TEXT,
  created_at      TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX idx_responses_document ON responses(project_id, document_id);
CREATE INDEX idx_responses_type ON responses(project_id, respondent_type);
```

### reviews
```sql
CREATE TABLE reviews (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id         UUID REFERENCES projects(id) ON DELETE CASCADE,
  document_id        UUID REFERENCES documents(id) ON DELETE CASCADE,
  field_name         TEXT NOT NULL,
  reviewer_id        UUID REFERENCES profiles(id),
  verdict            TEXT NOT NULL,
  chosen_response_id UUID REFERENCES responses(id),
  comment            TEXT,
  created_at         TIMESTAMPTZ DEFAULT now(),
  UNIQUE(project_id, document_id, field_name, reviewer_id)
);
CREATE INDEX idx_reviews_document ON reviews(project_id, document_id);
```

### question_meta
```sql
CREATE TABLE question_meta (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID REFERENCES projects(id) ON DELETE CASCADE,
  field_name  TEXT NOT NULL,
  priority    TEXT DEFAULT 'MEDIA' CHECK (priority IN ('ALTA', 'MEDIA', 'BAIXA')),
  UNIQUE(project_id, field_name)
);
```

## Row Level Security

```sql
-- profiles: usuario so ve o proprio
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own profile" ON profiles FOR ALL USING (auth.uid() = id);

-- projects: so membros veem
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members view projects" ON projects FOR SELECT USING (
  id IN (SELECT project_id FROM project_members WHERE user_id = auth.uid())
  OR created_by = auth.uid()
);
CREATE POLICY "Creator manages projects" ON projects FOR ALL USING (created_by = auth.uid());

-- project_members: membros veem, coordenadores gerenciam
ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Members view members" ON project_members FOR SELECT USING (
  project_id IN (SELECT project_id FROM project_members WHERE user_id = auth.uid())
);
CREATE POLICY "Coordinators manage members" ON project_members FOR ALL USING (
  project_id IN (
    SELECT project_id FROM project_members WHERE user_id = auth.uid() AND role = 'coordenador'
  )
);

-- Demais tabelas: SELECT para membros, ALL para coordenadores (mesmo padrao)
```

### Custo de RLS e índices de FK

A policy roda em toda linha que a query varre, então o que ela chama por linha se multiplica pelo tamanho da tabela. Toda migration segue três regras, e a suíte `supabase/tests/rls_fk_cost_guards.test.sql` (no `test:db`) reprova quem as quebrar:

- **Função chamada numa policy vai em `(SELECT ...)`.** `OR public.is_master()` é reavaliado linha a linha; `OR (SELECT public.is_master())` vira InitPlan e roda uma vez por query, com o mesmo resultado (as funções de identidade são `STABLE` e não dependem da linha). Vale para `is_master()`, `clerk_uid()`, `auth.uid()`, `auth.jwt()` e qualquer outra função sem argumento. Os helpers de conjunto já seguem a forma `project_id IN (SELECT public.auth_user_accessible_project_ids())`.
- **Helper do app (função de `public` ou `auth`) não recebe coluna da linha numa policy.** `user_id IN (SELECT public.auth_user_member_identity_ids(project_id))` correlaciona a subquery e reexecuta o helper por linha (~9x medido em `20260716155000`); chamado solto (`public.fn(project_id)`) ou em `FROM fn(col)`, idem. A forma equivalente sem correlação é a tupla: `(project_id, user_id) IN (SELECT m.project_id, m.user_id FROM public.auth_user_project_memberships() AS m)`.
- **Toda FK tem índice que comece pelas colunas dela** (em qualquer ordem), criado na mesma migration da FK. Sem ele, cada `DELETE` na tabela referenciada varre a tabela filha inteira para checar o `CASCADE`/`NO ACTION`. Índice parcial só conta se o filtro for `<coluna da FK> IS NOT NULL`. Em FK composta com `document_id`/`project_id`, a coluna seletiva vai na frente. As tabelas são pequenas, então `CREATE INDEX` comum dentro da migration; `CONCURRENTLY` não roda dentro da transação dela.

Exceção a qualquer das três só com justificativa escrita na própria suíte (listas `excecoes_*`). Origem: issue #708, itens 1 a 3.

## Queries Importantes

### Campos divergentes (comparacao)
```sql
WITH response_answers AS (
  SELECT r.document_id, r.respondent_name, r.respondent_type, r.id as response_id,
    r.is_latest, r.justifications, key as field_name, value as answer
  FROM responses r, jsonb_each_text(r.answers)
  WHERE r.project_id = $1 AND r.document_id = $2
),
field_stats AS (
  SELECT field_name, COUNT(DISTINCT answer) as distinct_answers, COUNT(*) as total_responses
  FROM response_answers
  WHERE is_latest = true OR respondent_type = 'humano'
  GROUP BY field_name
)
SELECT field_name FROM field_stats
WHERE distinct_answers > 1 AND total_responses >= $3;
```

## Vigia do banco

O workflow `.github/workflows/db-vigia.yml` dá sinal automático sobre o banco de produção, que antes dependia de alguém rodar SQL ou o checker na mão: o incidente de CPU de 20/08/2026 (1.695 rollbacks/s por 20 min, #706 e #708) só apareceu pelo alerta de CPU do Supabase. Falha abre uma issue por tipo de alerta, atribuída ao dono do repositório, e as falhas seguintes do mesmo tipo entram como comentário enquanto ela estiver aberta. Passada verde não fecha a issue: quem resolve fecha, e a próxima falha abre outra.

| Verificação | Agenda | Comando local | Issue de alerta |
| --- | --- | --- | --- |
| Saúde do Postgres | de hora em hora (minuto 13) | `npm run db:health` | `[Vigia do banco] saúde do Postgres` |
| Invariantes de dado | uma vez por dia (06:41 em Brasília) | `npm run invariants` | `[Vigia do banco] invariantes de dado` |

Os dois rodam a partir de `frontend/`, com `frontend/.env.local` ou `SUPABASE_ENV_PATH`. O `workflow_dispatch` roda um deles ou os dois sob demanda (`gh workflow run db-vigia.yml -f verificacao=saude`).

### O que a saúde do Postgres mede

`frontend/scripts/db-health/check-db-health.ts` lê as views de estatística pelo endpoint `/database/query/read-only` da Management API, o mesmo caminho da medição do incidente. Os limites ficam em `LIMITS` (`frontend/scripts/db-health/health.ts`), cada um com o porquê do valor ao lado; a calibragem usou a leitura de produção de 01/12/2026 (0,6 commit/s, 0,03 rollback/s, 17 de 120 conexões).

| Verificação | Reprova quando | Fonte |
| --- | --- | --- |
| Taxa de rollback | numa janela de 60 s, >= 1 rollback/s **e** >= 50% das transações | delta de `xact_commit`/`xact_rollback` em `pg_stat_database` |
| Consultas presas | consulta `active` há >= 5 min | `pg_stat_activity`, backends de cliente |
| Transações ociosas abertas | `idle in transaction` com transação aberta há >= 5 min | `pg_stat_activity` (produção roda com `idle_in_transaction_session_timeout = 0`) |
| Conexões | backends de cliente >= 80% de `max_connections` | `pg_stat_activity` e `max_connections` |

O relatório lista também, sem reprovar, o top 10 de `pg_stat_statements` por `total_exec_time` (acumulado desde o último reset) e quantos núcleos a execução ocupou na janela (delta da soma de `total_exec_time` dividido pela janela, que inclui espera e não só CPU). É a remedição da #708 como comando.

Saída do script: 0 dentro dos limites, 1 com limite estourado, 2 quando não deu para medir (variável faltando, token inválido, API fora). O 2 também abre o alerta.

**Só leitura**: quem garante é o servidor. O endpoint executa como `supabase_read_only_user`, com `transaction_read_only = on`, e devolve "cannot execute UPDATE in a read-only transaction" a qualquer escrita. O checker de invariantes só faz SELECT pelo PostgREST.

**Repositório público**: o log do Actions e as issues são públicos. Rodando no Actions (`GITHUB_ACTIONS=true`), o vigia de saúde não imprime texto de consulta (só `query_id`/`queryid`), e o de invariantes imprime só nome e contagem de cada invariante, sem ids, valores nem mensagens de erro. Para o detalhe, rode o comando local.

**Segredos do workflow**: `SUPABASE_ACCESS_TOKEN` (token pessoal da Management API, só no job de saúde) e `SUPABASE_SERVICE_ROLE_KEY` (só no job de invariantes). A URL do projeto vai no próprio workflow, porque não é segredo.
