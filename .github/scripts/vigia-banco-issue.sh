#!/usr/bin/env bash
# Registra um alerta do vigia do banco (db-vigia.yml) numa issue única por tipo.
#
# Uma issue aberta por título: a primeira falha a abre, atribuída ao dono do
# repositório; as seguintes, enquanto ela estiver aberta, viram comentário em
# vez de issue nova. Uma passada verde não comenta nem fecha nada: quem fecha é
# quem resolveu, e a falha seguinte abre outra. Mesmo desenho do
# notify-deploy-failure.yml.
#
# O relatório vai inteiro na issue, que é pública como o repositório: os
# scripts que o produzem já omitem texto de consulta e detalhe de invariante
# quando rodam no Actions.
set -euo pipefail

title="${1:-}"
report="${2:-}"
if [[ -z "$title" || -z "$report" ]]; then
  echo "uso: $0 <título> <arquivo-de-relatório>" >&2
  exit 64
fi

run_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
event_file="$(mktemp)"
body_file="$(mktemp)"
trap 'rm -f "$event_file" "$body_file"' EXIT

{
  echo "## Falha em $(date -u '+%Y-%m-%d %H:%M') UTC"
  echo
  echo "Execução: [abrir logs](${run_url})"
  echo
  echo '```'
  if [[ -s "$report" ]]; then
    cat "$report"
  else
    echo "(sem relatório: o passo falhou antes de medir; ver os logs da execução)"
  fi
  echo '```'
} >"$event_file"

export ALERT_TITLE="$title"
issue_number="$(
  gh issue list \
    --repo "$GITHUB_REPOSITORY" \
    --state open \
    --limit 1000 \
    --json number,title \
    --jq '[.[] | select(.title == env.ALERT_TITLE)][0].number // empty'
)"

if [[ -n "$issue_number" ]]; then
  gh issue comment "$issue_number" --repo "$GITHUB_REPOSITORY" --body-file "$event_file"
  exit 0
fi

{
  echo "Alerta aberto pelo vigia do banco (\`.github/workflows/db-vigia.yml\`). Enquanto esta issue estiver aberta, as falhas seguintes do mesmo tipo entram como comentário. Depois de resolver, feche-a: a próxima falha abre outra."
  echo
  echo "O que cada verificação mede, os limites e como rodar localmente (com os detalhes que o Actions omite): \`docs/DATABASE.md\`, seção \"Vigia do banco\"."
  echo
  cat "$event_file"
} >"$body_file"

gh issue create \
  --repo "$GITHUB_REPOSITORY" \
  --assignee "$GITHUB_REPOSITORY_OWNER" \
  --title "$title" \
  --body-file "$body_file"
