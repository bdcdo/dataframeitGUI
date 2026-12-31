# Banco de dados

Este arquivo guarda **o modelo e as regras** do banco: como a identidade chega à RLS, para que serve cada helper de policy, que papel e que flag dão acesso a quê, e o que uma migration nova precisa respeitar. Ele não copia DDL nem o SQL das policies, que envelhecem a cada migration: a versão anterior deste arquivo ainda ensinava as policies da migration `001` (mesmo precedente do `docs/UI.md`, [#611](https://github.com/bdcdo/dataframeitGUI/issues/611)).

A fonte viva é o banco com as migrations aplicadas:

- **Migrations**: `frontend/supabase/migrations/`, em ordem. O comentário no topo de cada uma explica o porquê da mudança.
- **Contratos**: as suítes de `frontend/supabase/tests/`, que rodam no `npm run test:db` e no CI. As de RLS são `rls_audit` (catálogo inteiro), `canonical_project_identity_rls` (o que cada papel alcança por projeto), `rls_fk_cost_guards` (custo) e `member_permission_rpcs` (flags).
- **Schema de uma tabela, policies e helpers**: com o Supabase local de pé (`npm run db:start`, nas versões da produção), `docker exec -it supabase_db_frontend psql -U postgres` e então `\d public.<tabela>`, `SELECT * FROM pg_policies WHERE tablename = '<tabela>'` ou `\sf public.<função>`.

## Identidade: do Clerk a `clerk_uid()`

A autenticação é do Clerk, e o Supabase Auth só guarda as linhas de `auth.users` que ancoram os `profiles`. O app manda ao PostgREST o session token do Clerk, que carrega o `sub` (id do usuário no Clerk) e dois custom claims: `supabase_uid` (o UUID do profile) e `role: "authenticated"`. O contrato está em `frontend/src/lib/supabase/server.ts`, e a sincronização Clerk↔Supabase em `frontend/src/lib/auth/clerk-sync.ts`.

**Na RLS, a identidade da sessão é sempre `public.clerk_uid()`.** Ela devolve o UUID do profile só quando `clerk_user_mapping` liga aquele `sub` àquele `supabase_uid`, com o mapping sincronizado (`access_sync_version >= 1`) e a conta não excluída no Clerk. Em qualquer outro caso devolve `NULL`, e as policies simplesmente não casam: a falha é fechada e silenciosa, então um claim faltando aparece como "sem permissão", não como erro. Não use `auth.uid()`: ele converte o `sub` para UUID, e o `sub` do Clerk (`user_...`) não é UUID, então a requisição inteira falha com `invalid input syntax for type uuid`. A regra de custo mais abaixo ainda o cita porque a suíte de custo cobre qualquer função de identidade, não porque ele sirva aqui.

Três regras de identidade que o banco impõe:

- **O vínculo Clerk↔profile é permanente.** O trigger de `clerk_user_mapping` recusa trocar qualquer dos dois lados; excluir a conta no Clerk marca `clerk_deleted`, revoga o acesso e não libera o UUID para outra conta.
- **Membro convidado existe antes da conta.** Adicionar alguém por e-mail cria, pela service key, um usuário em `auth.users` e o profile placeholder dele (`activated_at` nulo). No primeiro login, `claim_clerk_supabase_identity` liga a conta Clerk a esse UUID pelo e-mail verificado, e nunca reatribui um profile já ativado.
- **Uma pessoa, uma conta por projeto.** A conta logada é a única identidade: nenhuma conta age como outra. O vínculo de uma segunda conta a um membro, a conta-alias, nunca foi usado e saiu em `20261223210000_drop_member_email_links.sql`.

## Papéis e flags

- **Coordenador** e **pesquisador** são os valores de `project_members.role`. O coordenador gere o projeto (membros, documentos, atribuições, schema), e o pesquisador codifica, revisa e comenta.
- **Criador do projeto** (`projects.created_by`) tem os poderes de coordenador mesmo sem linha em `project_members`. Por isso os helpers de gestão são "coordenador **ou** criador".
- **Master** é quem está em `master_users` (`is_master()`). Não há bypass automático: o master só alcança a tabela cuja policy traz `OR (SELECT public.is_master())`, e cada policy decide se o traz.
- **Flags de membro** em `project_members`:
  - `can_resolve`: resolve pendências (erros do LLM, notas, dificuldades, comentários). Entra na RLS via `auth_user_resolver_project_ids()`;
  - `can_arbitrate`: torna o membro elegível para arbitragem. Não entra em policy, e sim nas RPCs que atribuem a tarefa ou gravam o veredito (`assign_arbitrator`, `submit_final_review_verdicts`; ver as regras abaixo);
  - `can_compare`: sem leitor no app desde que a Comparação passou a nascer só do sorteio ou de atribuição manual; a coluna ficou no banco;
  - `assignment_weight` e `assignment_cap`: peso e teto do membro no sorteio de atribuições. O banco só guarda; quem grava é `frontend/src/actions/assignments.ts`, e o default e a aplicação no sorteio ficam em `frontend/src/lib/lottery-utils.ts`.

  A flag `can_arbitrate` muda pela RPC `set_member_arbitration_permission`, e quem gere o projeto pode mexer nas flags da própria linha. Duas coisas ninguém faz sobre a própria linha de membro, salvo o master: mudar o próprio papel (trigger `enforce_project_members_column_guard_trigger`) e apagar a própria linha (policy restritiva "Members cannot remove their own identity").

## Helpers de policy

Os helpers são funções `SECURITY DEFINER STABLE` com `search_path` vazio. O `SECURITY DEFINER` deixa o helper ler `project_members` sem passar pela RLS dela, o que quebra a recursão de uma policy de `project_members` que consulta a própria tabela (origem: `003_fix_rls_recursion.sql`). Os `auth_user_*` derivam de `clerk_uid()`.

| Helper | Devolve | Uso em policy |
|---|---|---|
| `clerk_uid()` | UUID do profile da sessão, ou `NULL` | autoria global: `author_id`, `suggested_by`, `changed_by`, `resolved_by`, `created_by` |
| `is_master()` | se a sessão é master | `OR (SELECT public.is_master())` onde o master deve entrar |
| `auth_user_project_memberships()` | uma linha por projeto em que a sessão é membro, com papel e flags | linha que pertence a um membro, na forma de tupla (ver o custo abaixo) |
| `auth_user_project_ids()` | projetos em que a sessão é membro | leitura restrita a membros, sem o criador que não é membro |
| `auth_user_accessible_project_ids()` | projetos em que é membro mais os que criou | **padrão para ler** dado de projeto |
| `auth_user_coordinator_project_ids()` | projetos em que é coordenador | coordenação sem o criador |
| `auth_user_coordinator_or_creator_project_ids()` | projetos em que é coordenador mais os que criou | **padrão para gerir** (`FOR ALL`, `UPDATE`, `DELETE`) |
| `auth_user_resolver_project_ids()` | projetos em que tem `can_resolve` | resolver pendências |

## Regras para tabela e policy novas

- **RLS na mesma migration que cria a tabela**, com policies por papel e índice nas colunas que elas usam (regra do `CLAUDE.md`). A suíte `rls_audit` reprova, sem lista de nomes: tabela de `public` sem RLS, tabela sem policy que ainda dá privilégio a `anon`/`authenticated`, policy `USING (true)`, view sem `security_invoker`, função `SECURITY DEFINER` sem `search_path` vazio e função de trigger executável pelo cliente.
- **`anon` não alcança nada em `public`**: função nova leva `REVOKE ALL ... FROM PUBLIC, anon` na mesma migration, porque o Postgres dá `EXECUTE` a `PUBLIC` por padrão. A `rls_audit` reprova função ou relação ao alcance de `anon`, e `TRUNCATE` para `authenticated`.
- **Recusa por tela desatualizada ("mudou, recarregue") usa o SQLSTATE `P0R02`**, ou `P0R01` quando a rodada fechou, e nunca `40001`: o PostgREST 14 repete sem limite a transação que falha com ele. A `rls_audit` reprova função que o use.
- **Coluna de membro e coluna de autoria pedem helpers diferentes.** Coluna que aponta um membro do projeto (`respondent_id`, `reviewer_id`, `user_id` de atribuição, `self_reviewer_id`, `arbitrator_id`) → tupla com `auth_user_project_memberships()`; coluna de autoria → `clerk_uid()`. Comparar a coluna de membro só com `clerk_uid()` deixaria passar quem já saiu do projeto; usar o helper de membro numa coluna de autoria esconderia de quem criou o projeto sem ser membro o que essa pessoa mesma escreveu.
- **Escrita que depende de flag ou de invariante entre linhas vai por RPC**, que revalida sob lock e grava na mesma transação, em vez de policy. A policy cuida de quem vê e de quem mexe na própria linha.
- **`SECURITY INVOKER` é o certo quando quem chama já pode fazer cada gravação pela RLS**, e a função existe só para juntar as gravações numa transação ou conferir uma leitura sob lock (`save_coding_response`, `submit_compare_verdict`, `create_coding_assignment`). `SECURITY DEFINER` fica para quando a escrita precisa de um poder que a policy não dá. Nesse caso a função justifica o motivo, confere a permissão por dentro e não é executável sem login.
- **Resultado calculado no TypeScript vai junto com a leitura de que saiu** (`id` e `updated_at` da resposta e, quando a função a confere, revisão do schema). A função confere a leitura sob lock e recusa com `P0R02` se ela mudou; o app relê e tenta mais uma vez (`retryStaleWrite`). A regra não é copiada para SQL.
- **Tabela sem nenhuma policy nega tudo ao cliente** e só é lida ou escrita por RPC ou pela service key. É o desenho deliberado das tabelas de infraestrutura, marcadas "sem policy" no mapa abaixo. O uso da service key segue a regra de segurança do `CLAUDE.md` e o inventário de `supabase-admin-boundary.test.ts`.
- **FK entre tabelas com `project_id` leva o `project_id` junto**: `FOREIGN KEY (project_id, document_id) REFERENCES documents (project_id, id)`. Só com o id, uma linha poderia apontar para outro projeto. As colunas de escopo são `NOT NULL`, porque FK composta não confere nada quando uma delas é nula. Referência a `responses` presa ao documento, `(document_id, id)`, também vale, porque o documento já está preso ao projeto. Ao trocar uma FK, a antiga sai no mesmo `ALTER TABLE`: duas entre as mesmas tabelas fazem o PostgREST devolver `PGRST201` nos embeds. Quem cobra é a suíte `project_scoped_fks` (#603).
- **Teste em par**: a suíte SQL da policy nova prova o que cada papel consegue e o que não consegue. Uma asserção só de acesso permitido passa por vácuo.

### Custo de RLS e índices de FK

A policy roda em toda linha que a query varre, então o que ela chama por linha se multiplica pelo tamanho da tabela. Toda migration segue três regras, e a suíte `supabase/tests/rls_fk_cost_guards.test.sql` (no `test:db`) reprova quem as quebrar:

- **Função chamada numa policy vai em `(SELECT ...)`.** `OR public.is_master()` é reavaliado linha a linha; `OR (SELECT public.is_master())` vira InitPlan e roda uma vez por query, com o mesmo resultado (as funções de identidade são `STABLE` e não dependem da linha). Vale para `is_master()`, `clerk_uid()`, `auth.uid()`, `auth.jwt()` e qualquer outra função sem argumento. Os helpers de conjunto já seguem a forma `project_id IN (SELECT public.auth_user_accessible_project_ids())`.
- **Helper do app (função de `public` ou `auth`) não recebe coluna da linha numa policy.** `user_id IN (SELECT public.fn(project_id))` correlaciona a subquery e reexecuta o helper por linha (~9x medido em `20260716155000`); chamado solto (`public.fn(project_id)`) ou em `FROM fn(col)`, idem. A forma equivalente sem correlação é a tupla: `(project_id, user_id) IN (SELECT m.project_id, m.user_id FROM public.auth_user_project_memberships() AS m)`.
- **Toda FK tem índice que comece pelas colunas dela** (em qualquer ordem), criado na mesma migration da FK. Sem ele, cada `DELETE` na tabela referenciada varre a tabela filha inteira para checar o `CASCADE`/`NO ACTION`. Índice parcial só conta se o filtro for `<coluna da FK> IS NOT NULL`. Em FK composta com `document_id`/`project_id`, a coluna seletiva vai na frente. As tabelas são pequenas, então `CREATE INDEX` comum dentro da migration; `CONCURRENTLY` não roda dentro da transação dela.

Exceção a qualquer das três só com justificativa escrita na própria suíte (listas `excecoes_*`). Origem: issue #708, itens 1 a 3.

## Leitura acima de 1.000 linhas

O PostgREST corta toda resposta em `max_rows` (1.000, em `frontend/supabase/config.toml`) **sem erro**. Uma leitura que cresce com o projeto passa a decidir ou exibir com dado cortado: o sorteio repete par já atribuído, a nota resolvida volta como aberta. Conferido no PostgREST 16.7 do Supabase local, com 1.500 linhas:

| Forma | Volta |
|---|---|
| `select` | 1.000 |
| `select` com `.limit(5000)` | 1.000 |
| RPC que devolve linhas | 1.000 |
| embed para-muitos (`pai(filhos(...))`), por linha do pai | 1.000 |
| retorno de escrita (`update(...).select()`) | todas |

**Definição de pronto.** A área está fechada enquanto os cinco pontos valerem:

1. **Leitura que cresce com documentos, respostas ou pessoas×documentos é paginada** por `fetchAllAfterId` (`frontend/src/lib/supabase/fetch-all-paged.ts`): cursor na PK, que não repete nem pula linha com escrita no meio. O `select` precisa de `id`.
2. **Lista longa em `.in(...)` passa por `fetchAllIn`**, que divide a lista em lotes, porque ela viaja na URL, e pagina cada lote: cem documentos podem ter mais de mil respostas.
3. **A ordem da tela é decidida no TS**, depois da leitura: o cursor devolve a ordem da PK, que é aleatória. Documentos usam `byUploadOrder` (`frontend/src/lib/document-order.ts`).
4. **Página que falha não vira lista curta.** O helper devolve o que já leu junto com o erro; quem exibe ou decide usa `rowsOrThrow` ou trata o `error`.
5. **A leitura que não cresce mostra isso na própria expressão**: `.single()`, `.maybeSingle()`, `.limit()`, `.range()`, `head: true`, `.eq("id", ...)` ou `.eq("document_id", ...)`.

**A guarda** é a regra de ESLint `supabase-reads/require-bounded-read` (`frontend/eslint-rules/supabase-bounded-reads.mjs`), que roda no `npm run lint` e no CI sobre `src/` e `scripts/`. Ela reprova a leitura que não é paginada nem mostra o teto, e o helper de que só se lê o `data`. Não há lista de leituras isentas; a única lista é a das tabelas em que a linha é uma pessoa, um projeto, uma rodada ou um sorteio, e tabela nova começa fora dela. Duas convenções de nome fecham o que a sintaxe não vê: função que monta a query e a devolve termina em `Query`, e o teto é cobrado de quem a chama; RPC que devolve linhas do projeto começa com `read_`.

**Limites conhecidos**

- A regra não vê embed para-muitos com mais de 1.000 filhos por linha (hoje o único é `responses(count)`, que volta agregado) nem RPC de linhas sem o prefixo `read_`.
- Páginas são statements separados, sem snapshot: linha que muda de estado entre duas páginas pode sair no estado antigo. Para as respostas vigentes, `fetchLatestResponses` trata a troca.
- O CLI de LLM (`backend/services/llm_runner.py`) pagina por conta própria e não passa pela regra.

Origem: issues #708 (item 4) e #505.

## Falha de leitura

O supabase-js **não rejeita a promise** quando a query falha: devolve `{ data: null, error }`. Quem lê só o `data` trata a falha como "não há nada": a fila abre vazia, o formulário de configuração abre em branco e o próximo "Salvar" grava o branco.

**Definição de pronto.** A área está fechada enquanto os quatro pontos valerem:

1. **O `error` de toda query é lido ou segue com o resultado**, na leitura e na escrita. Página e lib lançam com `rowsOrThrow` (lista) ou `rowOrThrow` (uma linha), de `frontend/src/lib/supabase/fetch-all-paged.ts`, e a tela de erro mostra o código. Server Action que devolve `{ error }` usa `serverErrorScope` ou `caughtErrorCopy` (`frontend/src/lib/server-error.ts`).
2. **"Não existe" não é falha.** Leitura de uma linha usa `.maybeSingle()`: linha ausente ou escondida pela RLS volta `null`. Com `.single()`, zero linhas também é `error` (PGRST116).
3. **Seguir sem o dado é escolha escrita no código**: o `error` vai para o log, e o comentário diz por que a tela pode abrir assim. Vale para o que é acessório (nome de quem revisou, aba de fila, nome no cabeçalho), nunca para o que decide ou é salvo de volta.
4. **Escrita com lista que cresce passa por `writeIn`**, em lotes de 100, porque a lista do `.in(...)` viaja na URL. Não é tudo ou nada: a falha no meio deixa os lotes anteriores gravados, e a mensagem diz quantos foram. Só serve para escrita que se pode repetir com a lista inteira.

**A guarda** é a regra de ESLint `supabase-reads/require-error-handling` (`frontend/eslint-rules/supabase-query-errors.mjs`), que roda no `npm run lint` e no CI sobre `src/` e `scripts/`. Ela segue o resultado de cada `.from(...)`, `.rpc(...)`, `xQuery(...)`, helper de paginação e `writeIn` até o uso, inclusive em `Promise.all`, `.then` e variável, e reprova quando o `error` não chega a ninguém. Não há lista de exceções: quem degrada lê o `error` para registrá-lo.

**Limites conhecidos**

- A regra confere que o `error` é lido, e não o que se faz com ele.
- Função que devolve o resultado inteiro (`return supabase.from(...)`) passa, e o `error` ignorado por quem a chama não é visto, salvo se o nome terminar em `Query`. Na varredura por tipos de 22/12/2026 não havia nenhum caso.
- `.in(...)` de escrita fora de `writeIn` não é reprovado. O único que resta (`deleteAssignmentsOrThrow`) recebe as atribuições de um par documento e pessoa.
- As filas de `/analyze` ficam sem a aba quando a leitura que a decide falha: derrubar o layout tiraria também Codificar.

## PDFs no R2

O PDF original de um documento fica num bucket privado do Cloudflare R2, em `<project_id>/<document_id>/<pdf_hash>.pdf`. O R2 não cobra o tráfego, e cada abertura baixa o arquivo de novo. `documents.pdf_hash`, o SHA-256 do arquivo, diz que o documento tem PDF e serve para achar duplicata: o texto não identifica um PDF escaneado, que não tem texto.

O R2 não conhece a RLS. Todo acesso passa por `frontend/src/lib/server/document-pdfs.ts`, e quem o chama confere antes, no banco, o que a pessoa pode:

- **Ler** exige a linha em `documents`, lida com o token da pessoa. A tela usa o endereço fixo `/api/projects/<projeto>/documents/<documento>/pdf`, que confere o acesso a cada abertura e redireciona para um endereço assinado de uma hora. Quem tiver o endereço assinado abre o arquivo até ele vencer.
- **Enviar** é só da coordenação (`requireCoordinator`). O navegador manda o arquivo direto ao R2, num endereço que só aceita o tipo, o tamanho e o SHA-256 declarados, e só depois a linha é gravada (`frontend/src/actions/document-pdfs.ts`).
- **Trocar** não existe. O PDF de um documento não muda (gatilho em `pdf_hash`), porque as respostas valem para o que foi lido; juntar PDF a um documento que só tinha texto é permitido, e a importação faz isso quando o nome do arquivo é igual ao `external_id` (`attachPdf`).
- **Apagar** é do servidor, antes de apagar a linha (`hardDeleteDocuments`). `DELETE` por SQL em `documents` ou em `projects` deixa o arquivo no bucket.
- **Sobra conhecida**: fechar a aba entre o envio e a gravação deixa um arquivo privado sem documento. O mesmo acontece se o endereço de envio, que vale 15 minutos, for reusado depois de o arquivo ser descartado.

O CORS do bucket libera só o envio do navegador: origem `https://dataframeit.com.br`, método `PUT` e cabeçalhos `content-type` e `x-amz-checksum-sha256`. Sem o segundo cabeçalho, todo envio falha. A leitura é navegação (iframe e nova aba) e não precisa de CORS. A chave S3 do app tem leitura e escrita só nesse bucket, e `R2_BUCKET_URL` é `https://<conta>.r2.cloudflarestorage.com/<bucket>`. Os testes usam o endpoint S3 do Supabase local no lugar do R2.

O PDF sem texto grava `text = ''`, e é esse vazio que o CLI de LLM pula.

## Tabelas e views

Mapa do que existe e para que serve, conferido contra as migrations por `frontend/src/tooling/__tests__/database-doc.test.ts`.

**Identidade e acesso**

| Tabela | Para que serve |
|---|---|
| `profiles` | uma linha por pessoa, ancorada em `auth.users`; placeholder até o primeiro login (`activated_at`) |
| `clerk_user_mapping` | vínculo permanente conta Clerk ↔ profile, lido por `clerk_uid()`; sem policy |
| `master_users` | quem é master; sem policy |
| `project_members` | papel e flags de cada membro em cada projeto |

**Projeto, schema e rodadas**

| Tabela | Para que serve |
|---|---|
| `projects` | configuração do projeto: schema (`pydantic_fields` é a fonte de verdade; `pydantic_code` e `pydantic_hash` estão congeladas, sem uso), prompt, LLM, regras de comparação e automação, versão do schema |
| `schema_change_log` | histórico versionado das mudanças de schema (ver `CLAUDE.md`, regras do schema) |
| `schema_suggestions` | sugestões de mudança numa pergunta, feitas por membros e decididas pela coordenação; numa sessão de usuário, `resolved_by` só muda para o próprio usuário, por gatilho |
| `researcher_field_orders` | ordem das perguntas escolhida por cada pesquisador |
| `rounds` | rodadas de codificação de um projeto; `projects.current_round_id` aponta a atual |

O formato de cada item de `projects.pydantic_fields` é o schema Zod `PydanticField` em `frontend/src/lib/pydantic-field.ts`. O banco só confere a casca (`pydantic_fields_shape_valid`: array de objetos com `id` UUID e `name`, ambos únicos).

**Documentos e atribuições**

| Tabela | Para que serve |
|---|---|
| `documents` | documentos a codificar: o texto (`text`) e, quando há, o PDF original (`pdf_hash`; ver "PDFs no R2"); exclusão é lógica (`excluded_at`) |
| `assignment_batches` | cada sorteio ou distribuição de atribuições, com os parâmetros usados |
| `assignments` | tarefa de um membro num documento e numa rodada: codificação, comparação ou arbitragem. A fila da auto-revisão não é tarefa gravada: é calculada em `lib/server/auto-review-queue.ts`. `reopened_fields` guarda as perguntas alteradas que a pessoa ainda tem de rever numa codificação já enviada; quem as calcula é `lib/reopened-questions.ts`, e `apply_reopened_questions` confere que o cálculo saiu do que está gravado |

**Respostas e LLM**

| Tabela | Para que serve |
|---|---|
| `responses` | respostas de humanos e do LLM por documento; `is_latest` marca a vigente, `answer_field_hashes` a versão de cada pergunta respondida (NULL quando não se sabe; o banco recusa `{}`), e `schema_version_*` a versão do schema inteiro, obrigatória na vigente |
| `llm_runs` | execuções do CLI de LLM (status, progresso, erro) |

**Comparação**

| Tabela | Para que serve |
|---|---|
| `reviews` | veredito da Comparação por documento, campo e revisor, preso à versão da pergunta (`field_hash`); `reviewer_role` e `decided_at` são o papel do revisor e a data da última decisão, carimbados por gatilho, e decidem qual veredito vale quando há mais de um |
| `verdict_acknowledgments` | ciência ou contestação do respondente diante de um veredito |
| `value_equivalences` | equivalência "=" entre valores de um campo, no projeto inteiro (ver `docs/UI.md`) |
| `value_equivalence_history_entries` | equivalências de valor desfeitas ou superadas |
| `response_equivalence_history_entries` | equivalências entre duas respostas, o modelo anterior ao de valor; só consulta, nada grava nela |

A divergência que põe um documento na fila da Comparação não é query: é calculada no TS, em `computeDivergentFieldNames` (`frontend/src/lib/compare-divergence.ts`), porque depende do schema (versão e visibilidade de cada pergunta) e das equivalências de valor.

**Auto-revisão e arbitragem**

| Tabela | Para que serve |
|---|---|
| `field_reviews` | decisões da auto-revisão (humano diante do LLM) e da arbitragem em voto único (`blind_*` só nos vereditos do modelo antigo, de duas fases), uma linha por documento e campo divergente. Só as RPCs escrevem |
| `field_review_cycle_history_entries` | ciclos de `field_reviews` superados |

**Pendências e resoluções**

| Tabela | Para que serve |
|---|---|
| `project_comments` | comentários de membros: nota, pedido de exclusão de documento e ambiguidade |
| `error_resolutions` | decisão sobre divergência entre LLM e pesquisadores num campo |
| `note_resolutions` | resolução das notas que o pesquisador deixa na resposta (`justifications._notes`) |
| `difficulty_resolutions` | resolução das dificuldades que o LLM aponta na resposta |

**Views** (todas com `security_invoker`, então valem as policies das tabelas de base)

| View | Para que serve |
|---|---|
| `lottery_doc_stats` | situação de cada documento na rodada atual (codificações, resposta do LLM, atribuições abertas), para o sorteio |
| `lottery_round_work_counts` | atribuições abertas por rodada e tipo, para o sorteio |
| `auto_review_cycle_history` | ciclos de auto-revisão, vigentes e superados |
