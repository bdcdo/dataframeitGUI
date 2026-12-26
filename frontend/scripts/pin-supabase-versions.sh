#!/usr/bin/env bash
#
# Faz o `supabase start` subir o Postgres, o PostgREST e o Auth nas versões da
# produção, e não nas que vêm embutidas na CLI. Com PostgREST 16 local e 14 em
# produção, um laço que só existe no 14 passou por todos os testes (#1112).
#
# A CLI lê as versões de supabase/.temp (fora do git), onde o `supabase link`
# grava as do projeto remoto. O CI e quem não linkou recebem daqui as mesmas.
#
# Quando a produção for atualizada, troque os números aqui (e o `major_version`
# do config.toml, se o Postgres mudar de versão maior). As vigentes aparecem em
# supabase/.temp/*-version depois do `supabase link`.
set -euo pipefail

POSTGRES_VERSION="17.6.1.084"
POSTGREST_VERSION="v14.5"
GOTRUE_VERSION="v2.200.0"

cd "$(dirname "$0")/../supabase"
mkdir -p .temp
printf '%s' "${POSTGRES_VERSION}" > .temp/postgres-version
printf '%s' "${POSTGREST_VERSION}" > .temp/rest-version
printf '%s' "${GOTRUE_VERSION}" > .temp/gotrue-version
echo "Pilha local: Postgres ${POSTGRES_VERSION}, PostgREST ${POSTGREST_VERSION}, Auth ${GOTRUE_VERSION}"
