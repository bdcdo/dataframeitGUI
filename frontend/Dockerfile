# syntax=docker/dockerfile:1

FROM node:24-alpine AS base

# --- Dependencies ---
FROM base AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# --- Build ---
# Parte do estagio `deps`: copiar o node_modules de um estagio para o outro
# custava 21 s de deploy a cada mudanca do lock.
FROM deps AS builder
COPY . .

ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
# Variaveis NEXT_PUBLIC_* sao embutidas no bundle em build time; sem as do
# Clerk aqui, o cliente quebra em producao.
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_CLERK_SIGN_IN_URL
ARG NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL
ARG NEXT_DEPLOYMENT_ID

# O secret mount evita diretivas Dockerfile ARG/ENV persistentes e registro da
# chave no historico do comando.
# O Next a incorpora por design no manifesto server-only do build, copiado para
# a imagem final. O SHA identifica assets e navegacoes desta release.
#
# `test -s` (e nao apenas `required=true`): o mount so garante que o secret foi
# FORNECIDO, nao que tem conteudo. Com o secret ausente no repositorio, a env
# expande vazia, `--build-secret K=` satisfaz o mount, e o Next trata a chave
# vazia como ausente — volta a gerar uma chave aleatoria por build, os IDs das
# Server Actions voltam a girar e o deploy passa verde. Falhar aqui e a unica
# forma de esse caso nao passar em silencio.
#
# O cache mount guarda, entre builds do mesmo builder, o cache do Turbopack e o
# .tsbuildinfo: o build continua a compilar e a checar os tipos do projeto
# inteiro, mas so refaz o que mudou. Nao entra na imagem, e sem ele (builder
# novo, como no CI) o build e o completo.
RUN --mount=type=secret,id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,required=true \
    --mount=type=cache,target=/app/.next/cache \
    test -n "$NEXT_DEPLOYMENT_ID" \
    && test -s /run/secrets/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY \
    && NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="$(cat /run/secrets/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY)" npm run build

# --- Runtime ---
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"
ENV PORT=3000

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Cache de compilação do Node, preenchido no build: sem ele, toda partida a frio
# (as Machines param quando ociosas) recompila o servidor inteiro com a pessoa
# esperando. O cache vale só para o mesmo Node, usuário e caminho de arquivo, e
# por isso é gerado aqui, já como `nextjs`; se não valer, o Node o ignora.
ENV NODE_COMPILE_CACHE=/app/.compile-cache
RUN install -d -o nextjs -g nodejs "$NODE_COMPILE_CACHE"

USER nextjs

# As respostas não importam (sem as chaves do Clerk elas são erro), só os módulos
# que cada pedido carrega. O Node grava o cache ao encerrar.
RUN CLERK_SECRET_KEY=build node server.js & pid=$!; \
    for i in $(seq 60); do nc -z 127.0.0.1 "$PORT" && break; sleep 0.5; done; \
    for path in /api/health /auth/login; do \
      wget -q -T 20 -O /dev/null "http://127.0.0.1:$PORT$path" || true; \
    done; \
    kill -TERM "$pid"; wait "$pid"; \
    test -n "$(find "$NODE_COMPILE_CACHE" -type f | head -1)"

EXPOSE 3000

CMD ["node", "server.js"]
