# dataframeitGUI

Plataforma web para análise de conteúdo com IA, baseada na lib dataframeit.

## Funcionalidades

- **Coordenadores:** definem perguntas via Pydantic, atribuem documentos e configuram o LLM (prompt e modelo)
- **Pesquisadores:** codificam documentos respondendo perguntas, revisam divergencias
- **Comparacao automatica:** quando N+ respostas existem para um documento, divergencias sao identificadas
- **Classificacao LLM:** usa `dataframeit` para classificar documentos; a execução roda num CLI local (`backend/cli.py`), e o app lê e compara as respostas publicadas
- **Exportacao:** CSV e Markdown

## Arquitetura

- **Next.js 16** (App Router) — frontend + Server Actions
- **Supabase** — Postgres + Row Level Security (autenticacao via Clerk, nao o Auth nativo)
- **CLI local de LLM** (`backend/`, Python) — roda o `dataframeit` na máquina de quem executa e publica no Supabase com a service key; não há API publicada

## Instalacao

### Frontend

Requer Node.js 24.15 ou mais recente.

```bash
npm --prefix frontend install
cp frontend/.env.local.example frontend/.env.local
# Preencha frontend/.env.local sem versionar credenciais.
npm --prefix frontend run dev
```

### Provisionamento de worktrees

O arquivo de ambiente do frontend vive num diretório **fonte canônico**, fora de qualquer checkout ou worktree:

```
~/.config/dataframeitGUI/frontend/.env.local
```

Crie o arquivo uma única vez, a partir de `frontend/.env.local.example`, e preencha com os valores reais. Para manter os segredos noutro lugar, aponte `DATAFRAMEITGUI_ENV_HOME` para o diretório desejado.

A partir daí **não há passo manual**: o hook de `post-checkout` (instalado por `pre-commit install`, junto dos demais) roda o bootstrap a cada `git worktree add` e `git checkout`, e a worktree nova já nasce com o symlink configurado. Para provisionar ou reparar à mão:

```bash
./frontend/scripts/worktree-env/bootstrap.sh                    # fonte canônica
./frontend/scripts/worktree-env/bootstrap.sh --source /outro/frontend
```

O bootstrap valida as atribuições não comentadas de `.env.local.example`, cria o symlink e falha antes de alterar a worktree se a fonte estiver incompleta. É **idempotente e reparador**: link já correto é no-op, link quebrado ou apontando para outra fonte é refeito, e arquivo real no destino faz o script recusar — nunca sobrescreve conteúdo, que pode ser a única cópia de um segredo. Ele não copia credenciais e não descobre checkouts pelo layout dos diretórios.

Use uma fonte fora da worktree para evitar que a remoção de outra worktree quebre o link. Nunca adicione `.env.local` ou seu symlink ao Git. O modelo versionado é `.env.local.example`.

### CLI de LLM (backend)

O LLM roda localmente, pelo CLI em `backend/cli.py`, e não por uma API publicada. Prompt, provedor, modelo e parâmetros vêm do projeto (aba **LLM → Configurar**), e o resultado aparece no app como antes: respostas, aba Execuções, Comparação e auto-revisão.

```bash
cd backend
uv sync
cp .env.example .env  # SUPABASE_URL, SUPABASE_SERVICE_KEY, chaves dos provedores
uv run --env-file .env python -m cli run --project <id>                  # todos os documentos; confirma se já houver resposta
uv run --env-file .env python -m cli run --project <id> --filter-mode all  # todos, sem perguntar (scripts)
uv run --env-file .env python -m cli run --project <id> --filter-mode pending  # só os que faltam
uv run --env-file .env python -m cli run --project <id> --filter-mode random_sample --sample-size 20
uv run --env-file .env python -m cli prompt --project <id>               # prompt final que a execução usa
```

Sem `--filter-mode`, o `run` cobre todos os documentos. Se algum já tem resposta do LLM, ele diz quantos serão refeitos e pede confirmação; sem terminal, falha antes de chamar o provedor. Escolher o modo na linha de comando dispensa a pergunta, porque a escolha já declara a intenção: um script escreve `--filter-mode all` ou `--filter-mode pending`.

Ao terminar, o `run` mostra a cobertura: quantas respostas eram esperadas, quantas vieram e quais perguntas ficaram sem resposta. Documento com pergunta sem resposta conta como parcial, no CLI e nas abas Execuções e Respostas; condicional que não se aplica e opcional em branco não contam como falta.

`--env-file` põe no ambiente também as chaves dos provedores (`GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`), que o LangChain lê de lá. A service key dá acesso a todos os projetos e ignora a RLS: o `.env` fica só na máquina de quem roda o LLM. Durante a execução o CLI renova o heartbeat da run enquanto o processo estiver de pé. Ctrl+C, `kill` e fechar o terminal fecham a run como erro; uma run cujo processo morreu sem fechar (`kill -9`, queda da máquina) sai do badge "LLM em execução" depois de 10 minutos sem heartbeat e é marcada como abandonada na execução seguinte do mesmo projeto. O CLI recusa começar com outra execução viva no projeto, a menos que receba `--force`.

### Supabase Local

```bash
cd frontend
npm run db:start
npx supabase db push
```

O `db:start` sobe o Postgres, o PostgREST e o Auth nas versões da produção (`scripts/pin-supabase-versions.sh`). Um banco local criado no Postgres 15 não abre no 17: rode `npx supabase stop --no-backup`, que apaga os dados locais, e suba de novo.

## Secret scanning

O repositório roda [gitleaks](https://github.com/gitleaks/gitleaks) em dois pontos: no CI (`.github/workflows/secret-scan.yml`, chamado pelo `ci.yml` em todo PR e em push para `main`) e como hook de pre-commit local. Para habilitar o hook (uma vez por checkout):

```bash
pipx install pre-commit   # ou: uv tool install pre-commit
pre-commit install
```

A partir daí, cada commit é varrido em busca de segredos antes de entrarem no histórico.

## Deploy (Produção)

Produção é o frontend no **Fly.io** (`gru`) mais o Supabase, com deploy **automático por CI** a partir de merge na `main`: `frontend/**` dispara `frontend-fly-deploy.yml` (app `gui-analise-sistematica-frontend`). Domínio: `dataframeit.com.br`. O backend não tem deploy: é o CLI local de LLM (seção "CLI de LLM").

Se um deploy falhar, o workflow abre um incidente atribuído ao owner com a aplicação, o commit e o link da execução; novas falhas da mesma aplicação são adicionadas ao incidente aberto. Depois de confirmar a recuperação de produção, feche a issue para que uma falha futura abra outro incidente. Deploy verde não gera ruído.

### 1. Supabase Cloud

1. Criar projeto em [supabase.com](https://supabase.com)
2. Antes do deploy da aplicação, revisar `npx supabase db push --remote --dry-run` e aplicar manualmente apenas as migrations esperadas de `frontend/supabase/migrations/` (`npx supabase db push --remote`; sem `--remote`, a CLI 3.x mira a pilha local); não usar `--include-all` para incorporar migrations retroativas
3. Auth é via **Clerk** (não o Auth nativo do Supabase); o RLS valida o JWT do Clerk
4. Anotar: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`

### 2. Frontend (Fly.io — `gui-analise-sistematica-frontend`)

Config em `frontend/fly.toml`. As `NEXT_PUBLIC_*` ficam em `[build.args]` (embutidas no bundle em build time, todas públicas por design); os secrets de runtime (`CLERK_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CLERK_WEBHOOK_SECRET`, `R2_*`) via `fly secrets set`:

```bash
cd frontend
fly secrets set CLERK_SECRET_KEY=sk_... \
  SUPABASE_SERVICE_ROLE_KEY=your-key \
  CLERK_WEBHOOK_SECRET=whsec_... \
  R2_BUCKET_URL=https://<conta>.r2.cloudflarestorage.com/<bucket> \
  R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
  -a gui-analise-sistematica-frontend
# Fallback; o normal é via CI. Sem o SHA e a chave, o build falha (ver
# "Chave das Server Actions" abaixo, inclusive sobre qual chave usar aqui).
fly deploy -c fly.toml --remote-only -a gui-analise-sistematica-frontend \
  --build-arg NEXT_DEPLOYMENT_ID="$(git rev-parse HEAD)" \
  --build-secret NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="${NEXT_SERVER_ACTIONS_ENCRYPTION_KEY:?defina a chave antes}"
fly scale count 2 --region gru -a gui-analise-sistematica-frontend   # só se o fallback rodar com menos de duas
```

O endpoint de webhook do Clerk em produção é `https://dataframeit.com.br/api/webhooks/clerk`. Ele deve assinar e entregar `user.created`, `user.updated` e `user.deleted`; o signing secret correspondente fica em `CLERK_WEBHOOK_SECRET`. Ao ativar uma rota nova de reconciliação, configure esses três eventos somente depois que o frontend compatível estiver no ar e confirme uma entrega `2xx` de cada tipo — uma rota antiga pode responder `2xx` sem processar eventos que ainda não conhece.

Mudanças que dependem de RPCs, constraints ou colunas novas seguem ordem estrita: backup e preflight, reparo de dados incompatíveis, migrations, verificação de pós-condições, deploy do frontend do mesmo SHA e smokes autenticados. Depois que o schema novo recebe escritas, o rollback suportado é roll-forward; não edite uma migration já registrada.

O frontend opera com duas Machines `shared-cpu-1x` de 1 GB sob demanda (`auto_stop_machines = "stop"`, `min_machines_running = 0`): o proxy para a Machine ociosa e a religa no primeiro request. São duas porque, em 2026-08-10, com uma só em `stop`, o host de `gru` ficou sem CPU livre, a Machine parada não conseguiu voltar e o site ficou fora do ar até ser recriada à mão em outro host; com duas, o proxy acorda a outra. O `suspend` está fora: em 2026-11-03 uma Machine voltou da pausa com o relógio quase 11 h atrás, e o Clerk recusou as sessões. O workflow converge a topologia com `flyctl scale count 2` depois do preflight, recusa mais de duas Machines antes do deploy e, depois da atualização, liga as que estiverem paradas e valida cardinalidade, região, tamanho, autostop `stop` e health **de cada uma**. O vigia continua sondando de hora em hora, o que acorda uma Machine por alguns minutos (menos de US$ 1/mês): é essa sonda que descobre uma Machine parada que não consegue voltar.

Para a Machine que mesmo assim não volte, o vigia agendado (`.github/workflows/fly-vigia.yml`) olha a app a cada 15 minutos e, uma vez por hora, chama o health e confere o relógio de cada Machine iniciada; relógio a mais de 30 s do runner falha o job, sem recriar nada. Machine em estado `failed`, em crash loop ou que, com a sonda vermelha, recusa o start por falta de capacidade no host é clonada em `gru` (o scheduler escolhe outro host) e a original destruída; o job falha de propósito para gerar notificação. O clone recebe o nome `vigia-<id da original>`: se o destroy da original falhar, a app fica com uma Machine a mais, e a passada seguinte reconhece o clone pelo nome e só repete o destroy, sem clonar de novo. Se o clone não estiver de pé, o vigia não destrói nem clona nenhuma das duas e só avisa. Start que falha por outro motivo (erro da API, lease ocupado) não recria nada: o job só falha e avisa.

A separação entre hosts é *best-effort* do scheduler do Fly e não é verificável pela CLI (nem `machine list --json` nem `machine status` expõem o host), então o contrato automatizado cobre a cardinalidade e a saúde, não a anti-afinidade. As duas Machines seguem em `gru`: isto não protege contra queda de região.

#### Chave das Server Actions (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`)

É um secret do **repositório no GitHub** (`Settings → Secrets and variables → Actions`), não do Fly. O `frontend-fly-deploy.yml` o entrega ao build como BuildKit secret (`--build-secret`). O Next usa a chave como sal dos IDs das Server Actions e a grava no manifesto server-only da imagem, então quem lê a imagem lê a chave. Como o valor é o mesmo de um build para o outro, os IDs também são, e uma aba aberta durante um deploy continua salvando (#511).

O build **falha** se o secret estiver ausente (`required=true`) ou vazio (`test -s`) no `frontend/Dockerfile`. Isso é proposital e não é defeito do pipeline: com a chave vazia, o Next voltaria a sortear uma por build, os IDs voltariam a mudar a cada deploy e o deploy passaria verde. O GitHub não deixa ler o valor de volta, por isso o fallback manual acima só preserva os IDs com a chave guardada em outro lugar. Com outra chave, o fallback é uma rotação, com o efeito descrito abaixo; grave a mesma chave no secret do GitHub, ou o próximo deploy do CI troca de novo.

**Efeito de trocar a chave.** Todos os IDs mudam de uma vez, então o deploy seguinte produz o mesmo descompasso que o #511 corrigiu, agora de forma planejada. Em toda aba aberta antes do deploy, cada chamada de Server Action falha até a página ser recarregada: o servidor responde `Failed to find Server Action` (aparece nos logs do Fly), e a codificação mostra o aviso de que não salvou. O aviso sugere tentar de novo sem recarregar, o que vale para um deploy comum, mas aqui nenhuma nova tentativa funciona nessa aba. As respostas não salvas ficam no rascunho local do navegador (#608) e voltam a ser oferecidas depois de recarregar. Isso acontece uma única vez por aba, e os deploys seguintes com a chave nova voltam a preservar os IDs.

Rotacione quando a chave puder ter vazado, e não por rotina. Hoje ela só serve de sal, porque nenhuma Server Action do app captura variáveis de componente (todas vêm de módulos `"use server"` em `frontend/src/actions/`). Se uma passar a capturar, a chave também cifra essas variáveis.

**Como rotacionar:**

1. Escolha uma janela de baixo uso e avise quem estiver codificando para salvar antes do deploy e recarregar a página depois dele.
2. Gere uma chave AES-256 em base64 (32 bytes, o mesmo formato que o Next gera sozinho) e confira o tamanho, que deve sair `32`. O Next não valida o formato no build, só ao usar a chave:

   ```bash
   KEY="$(openssl rand -base64 32)"
   printf %s "$KEY" | base64 -d | wc -c
   ```

3. Anote o ID atual de uma Server Action pública, para comparar depois. A página de login carrega uma, a `invalidateCacheAction` do Clerk:

   ```bash
   SITE=https://dataframeit.com.br
   curl -fsS "$SITE/auth/login" | grep -oE '/_next/static/chunks/[^"?]+\.js' | sort -u \
     | while read -r c; do curl -fsS "$SITE$c"; done \
     | grep -oE 'createServerReference\)\("[0-9a-f]{42}"' | sort -u
   ```

4. Se quiser poder usar o fallback manual sem rotacionar de novo, guarde a chave também em outro lugar. Depois atualize o secret em `Settings → Secrets and variables → Actions → NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` (ou `printf %s "$KEY" | gh secret set NEXT_SERVER_ACTIONS_ENCRYPTION_KEY --repo bdcdo/dataframeitGUI`) e faça o deploy logo em seguida, a partir de um commit **ainda não implantado**: o próximo merge que toque `frontend/**`, ou `Run workflow` depois de um commit novo na `main`. Um re-run, ou `Run workflow` sobre o commit já implantado, pode reaproveitar do cache do builder a camada do `npm run build` feita com a chave antiga. O valor do secret não entra na chave de cache do BuildKit ([doc do Docker](https://docs.docker.com/build/cache/invalidation/)), enquanto o SHA, que entra como `NEXT_DEPLOYMENT_ID`, entra.
5. Com o deploy verde, rode de novo o comando do passo 3. Se o ID mudou, o build usou a chave nova. Se o ID continua igual, o build veio do cache com a chave antiga (passo 4) e o deploy precisa ser refeito. Fora a chave, o ID só muda se o próprio módulo da action mudar, por exemplo numa atualização do `@clerk/nextjs` que mova ou renomeie a action. Portanto evite rotacionar no mesmo deploy de uma atualização do Clerk.

### Variáveis de ambiente

| Variável | Onde | Descrição |
|----------|------|-----------|
| `SUPABASE_URL` | CLI de LLM (`backend/.env`) | URL do projeto Supabase |
| `SUPABASE_SERVICE_KEY` | CLI de LLM (`backend/.env`) | Service role key |
| `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | CLI de LLM (`backend/.env`) | Chaves dos provedores, conforme o modelo do projeto |
| `NEXT_PUBLIC_SUPABASE_URL` | Frontend (`fly.toml [build.args]`) | URL do projeto Supabase |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Frontend (`fly.toml [build.args]`) | Anon/publishable key |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Frontend (`fly.toml [build.args]`) | Publishable key do Clerk |
| `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` | Frontend (secret do GitHub Actions, entregue ao build) | Chave AES-256 em base64, estável entre builds; sal dos IDs das Server Actions. Rotação em "Chave das Server Actions" |
| `CLERK_SECRET_KEY` | Frontend (Fly secret) | Secret key do Clerk |
| `SUPABASE_SERVICE_ROLE_KEY` | Frontend (Fly secret) | Service role (server actions) |
| `CLERK_WEBHOOK_SECRET` | Frontend (Fly secret) | Signing secret do webhook do Clerk |
| `R2_BUCKET_URL`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Frontend (Fly secret) | Bucket dos PDFs no Cloudflare R2 e chave S3 com leitura e escrita só nele. Sem elas, o app funciona, menos importar, abrir e apagar PDF |

## Estrutura do Projeto

```
frontend/     # Next.js 16 + shadcn/ui + Tailwind v4
backend/      # CLI local de LLM (dataframeit)
docs/         # Especificacoes tecnicas
```

## Licença e contribuições

O código está sob a [licença MIT](LICENSE).

Para contribuir, abra uma issue antes do PR: o projeto tem um mantenedor só, e PR sem conversa prévia pode ficar sem revisão. O que roda em PR de fork está em [`docs/CODE_QUALITY_TOOLING.md`](docs/CODE_QUALITY_TOOLING.md#pr-de-fork).
