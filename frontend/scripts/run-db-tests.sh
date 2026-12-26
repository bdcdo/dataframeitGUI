#!/usr/bin/env bash
#
# Roda TODAS as suítes de contrato do banco numa varredura única e reporta cada
# uma, em vez do encadeamento por `&&` do antigo `test:db`. O `&&` parava na
# primeira falha e escondia as demais — foi por isso que quatro suítes ficaram
# vermelhas na main sem ninguém ver (issue #557). Aqui nenhuma falha interrompe
# a varredura; o exit code agrega o resultado do conjunto de gate.
#
# Dois formatos de suíte convivem (ver run-sql-test.sh): `responses_llm_actor_
# integrity` é pgTAP e roda por `supabase test db`; as demais sinalizam falha
# com `RAISE EXCEPTION 'FALHOU ...'` e rodam por psql com ON_ERROR_STOP=1.
#
# Cinco guardas fecham os modos de drift que originaram ou disfarçariam a #557
# (a quarta veio da #650; a quinta, da #735):
#   1. Drift disco↔runner: a causa raiz da #557 foi uma suíte .test.sql fora de
#      toda cadeia. Aqui, qualquer .test.sql no disco não classificado em um dos
#      três conjuntos — ou qualquer suíte listada sem arquivo no disco — derruba
#      o gate ANTES de rodar. O estado "suíte fora do gate" fica irrepresentável.
#   2. KNOWN_RED que fica verde: quando uma órfã rastreada passa a passar, o gate
#      falha pedindo a promoção para GATE_SUITES — a exceção não apodrece
#      silenciosamente até alguém reparar (drift no sentido bom, mas ainda drift).
#   3. Diagnóstico em falha: a saída de cada suíte vai para um log; em FAIL de
#      gate a cauda é impressa, sem exigir re-run da suíte.
#   4. KNOWN_RED fóssil: toda entrada aponta para uma issue (#N) ABERTA. Uma
#      suíte silenciada por issue fechada ou inexistente derruba o gate antes de
#      rodar. Fora do CI, sem `gh`, sem rede ou sem login, a consulta é pulada
#      com aviso (fail-open); no CI ela reprova.
#   5. Privilégio perdido: as suítes concorrentes commitam na pilha local, que o
#      app também usa. Privilégio de tabela que um papel da API tinha
#      antes da varredura e não tem depois derruba o gate.
#
# Uso: `npm run test:db` roda tudo; `npm run test:db -- <suíte> [<suíte>...]`
# roda só as nomeadas (o nome do arquivo sem `.test.sql`, ou
# `frontend_integration` ou `backend_integration`). As listas abaixo são a fonte única das suítes.

# Sem `-e`: a varredura precisa continuar após uma suíte falhar.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 2

# Preflight: o container precisa estar RODANDO, não só existir. Um container
# parado passaria por `docker inspect` puro e cada suíte falharia com a saída
# suprimida — 13 FAIL opacos em vez de uma mensagem legível.
CONTAINER="${SUPABASE_DB_CONTAINER:-supabase_db_frontend}"
if [[ "$(docker inspect -f '{{.State.Running}}' "${CONTAINER}" 2>/dev/null)" != true ]]; then
  echo "container ${CONTAINER} não está rodando — rode 'npm run db:start' antes." >&2
  exit 2
fi

# Postgres de outra versão maior que a do config.toml é volume antigo: as suítes
# passariam sem provar nada sobre a produção.
want_major="$(sed -n 's/^major_version = //p' supabase/config.toml)"
got_major="$(docker exec "${CONTAINER}" psql -U postgres -X -qAt -c "SELECT current_setting('server_version_num')::int / 10000" 2>/dev/null)"
if [[ "${got_major}" != "${want_major}" ]]; then
  echo "o banco local é Postgres '${got_major}' e a produção é ${want_major} — rode 'npx supabase stop --no-backup' (apaga os dados locais) e 'npm run db:start'." >&2
  exit 2
fi

TESTS_DIR="supabase/tests"

# pgTAP — roda por `supabase test db`.
PGTAP_SUITES=(
  responses_llm_actor_integrity
  response_references_document_scoped
)

# Suítes de gate (fail-closed): qualquer falha aqui derruba o exit code.
GATE_SUITES=(
  canonical_project_identity_rls
  clerk_mapping_completion
  auto_review_decision
  atomic_replace_rpcs
  explicit_assignment_rounds
  projects_current_round
  assignments_completed_at
  project_scoped_fks
  projects_pydantic_fields_shape
  round_write_maintenance
  llm_runs_round
  reviews_round_id
  reviews_field_hash
  reviews_decision_stamp
  judgments_follow_question
  both_correct_common_value
  llm_error_decision_follows_field_hash
  replace_documents_keeps_judged_text
  verdict_acknowledgments_pinned
  note_resolution_follows_note
  llm_error_decisions
  llm_error_decisions_concurrency
  member_permission_rpcs
  project_members_column_guard
  responses_one_latest_human
  responses_one_latest_llm_cross_round
  auto_review_submit_concurrency
  responses_latest_human_concurrency
  response_round_serialization
  arbitration_reopen
  rls_audit
  remove_project_member_self_identity
  self_comparison_exception
  schema_revision_rpcs
  error_resolution_cycle
  schema_revision_serialization
  value_equivalences
  rls_fk_cost_guards
  document_pdfs
)

# Suíte vermelha no formato "suíte:#N". Roda e é reportada, mas NÃO
# derruba o gate até ser consertada. Isto NÃO é silenciamento: aparece no resumo
# com sua issue; ao consertar, mover para GATE_SUITES (a guarda 2 força esse
# passo). Vazia hoje: value_equivalences (#913) foi a última, e passou a rodar
# como `supabase_admin` (diretiva no topo da suíte, lida pelo run-sql-test.sh).
KNOWN_RED=()

contains() {
  local needle="$1" candidate
  shift
  for candidate in "$@"; do
    [[ "$candidate" == "$needle" ]] && return 0
  done
  return 1
}

# ── Guarda 1: drift entre o runner e o disco (fecha a causa raiz da #557). ────
# O conjunto classificado é a união dos três; a fonte da verdade de "quem é
# suíte" é o glob *.test.sql. Divergência nos dois sentidos derruba o gate antes
# de rodar qualquer coisa.
CLASSIFIED=("${PGTAP_SUITES[@]}" "${GATE_SUITES[@]}")
for index in "${!KNOWN_RED[@]}"; do
  CLASSIFIED+=("${KNOWN_RED[index]%%:*}")
done

drift=()
for f in "${TESTS_DIR}"/*.test.sql; do
  [[ -e "$f" ]] || continue
  base="$(basename "$f" .test.sql)"
  contains "$base" "${CLASSIFIED[@]}" || drift+=("não classificada no runner: ${base}")
done
for s in "${CLASSIFIED[@]}"; do
  [[ -f "${TESTS_DIR}/${s}.test.sql" ]] || drift+=("listada mas ausente no disco: ${s}")
done
if [[ ${#drift[@]} -gt 0 ]]; then
  echo "▸ drift entre o runner e ${TESTS_DIR}/ — corrija antes de rodar:" >&2
  printf '   - %s\n' "${drift[@]}" >&2
  echo "adicione a suíte a GATE_SUITES/KNOWN_RED (ou remova a entrada obsoleta)." >&2
  exit 1
fi

# Suítes pedidas na linha de comando; nenhuma = todas. Nome fora das listas é
# erro, e não um subconjunto vazio que passaria em silêncio.
SELECTED=("$@")
for name in "$@"; do
  if ! contains "$name" frontend_integration backend_integration "${CLASSIFIED[@]}"; then
    echo "suíte desconhecida: ${name} (veja GATE_SUITES/PGTAP_SUITES/KNOWN_RED)" >&2
    exit 2
  fi
done
selected() { [[ ${#SELECTED[@]} -eq 0 ]] || contains "$1" "${SELECTED[@]}"; }

pass=()
fail_gate=()
fail_known=()
promote=()

# Log por suíte para diagnóstico em falha (guarda 3), limpo ao sair.
LOG_DIR="$(mktemp -d)"
trap 'rm -rf "${LOG_DIR}"' EXIT

run_pgtap() {
  if [[ -n "${SUPABASE_DB_NAME:-}${SUPABASE_DB_CONTAINER:-}" ]]; then
    local port
    port="$(docker inspect -f '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "${CONTAINER}")"
    if [[ ! "$port" =~ ^[0-9]+$ ]]; then
      echo "container sem porta PostgreSQL publicada"
      return 2
    fi
    # A CLI 3.x pede confirmação para todo alvo --remote, mesmo de loopback, e
    # sem terminal recusa sem `--yes`; o alvo aqui é sempre o container local.
    PGPASSWORD=postgres npx supabase test db "${TESTS_DIR}/$1.test.sql" \
      --remote="postgresql://postgres@127.0.0.1:${port}/${SUPABASE_DB_NAME:-postgres}" --yes
  else
    npx supabase test db "${TESTS_DIR}/$1.test.sql"
  fi
}

run_psql() {
  bash scripts/run-sql-test.sh "${TESTS_DIR}/$1.test.sql"
}

# No GitHub Actions o database-tests.yml roda tudo num passo só, e o passo por
# suíte de antes mostrava a saída inteira de cada uma e, num travamento, qual
# estava rodando. Lá cada suíte vira um grupo, aberto antes de ela rodar e com
# a saída inteira enquanto roda, e a falha de gate vira anotação.
in_ci() { [[ ${GITHUB_ACTIONS:-} == true ]]; }

# Roda uma suíte com a saída no log dela e a reporta: gate|#N, suíte, comando.
run_suite() {
  local policy="$1" suite="$2" code
  shift 2
  if in_ci; then
    echo "::group::${suite}"
    "$@" 2>&1 | tee "${LOG_DIR}/${suite}.log"
    code=${PIPESTATUS[0]}
    echo "::endgroup::"
  else
    "$@" >"${LOG_DIR}/${suite}.log" 2>&1
    code=$?
  fi
  report "${suite}" "${code}" "${policy}"
}

tail_log() {
  echo "    ── saída (cauda):"
  tail -n 15 "${LOG_DIR}/$1.log" | sed 's/^/    /'
}

report() {
  local suite="$1" code="$2" policy="$3"
  if [[ ${code} -eq 0 ]]; then
    if [[ $policy != gate ]]; then
      # Guarda 2: órfã conhecida-vermelha passou — força a promoção.
      printf '  VERDE %s (era conhecida-vermelha %s — promova para GATE_SUITES)\n' \
        "${suite}" "$policy"
      promote+=("${suite}")
    else
      printf '  PASS  %s\n' "${suite}"
      pass+=("${suite}")
    fi
  elif [[ $policy == gate ]]; then
    printf '  FAIL  %s\n' "${suite}"
    fail_gate+=("${suite}")
    if in_ci; then
      echo "::error title=Suíte do banco ${suite}::falhou; saída inteira no grupo ${suite} do passo"
    else
      tail_log "${suite}"
    fi
  else
    printf '  RED*  %s (conhecida, %s)\n' "${suite}" "$policy"
    fail_known+=("${suite}")
  fi
}

# ── Guarda 4 (ver o cabeçalho): toda KNOWN_RED aponta para issue aberta. ─────
# Fechada a issue, ou a suíte foi consertada e vai para GATE_SUITES, ou a
# exceção perdeu o dono. No CI o workflow dá o token ao `gh`.
KNOWN_RED_REPO=bdcdo/dataframeitGUI
fossil=()
for index in "${!KNOWN_RED[@]}"; do
  s="${KNOWN_RED[index]%%:*}"
  ref="${KNOWN_RED[index]#*:}"
  if [[ ! "$ref" =~ ^#([0-9]+)$ ]]; then
    fossil+=("${s}: '${ref}' não é referência de issue (#N)")
    continue
  fi
  if state="$(gh issue view "${BASH_REMATCH[1]}" --repo "${KNOWN_RED_REPO}" \
    --json state -q .state 2>"${LOG_DIR}/gh.err")"; then
    [[ "$state" == OPEN ]] || fossil+=("${s}: ${ref} está ${state}")
  elif grep -q "Could not resolve to an issue" "${LOG_DIR}/gh.err"; then
    fossil+=("${s}: ${ref} não existe em ${KNOWN_RED_REPO}")
  elif in_ci; then
    fossil+=("${s}: não deu para conferir ${ref} no GitHub: $(head -1 "${LOG_DIR}/gh.err")")
  else
    echo "aviso: não deu para conferir ${ref} de ${s} no GitHub (gh ausente, sem rede ou sem login); seguindo." >&2
  fi
done
if [[ ${#fossil[@]} -gt 0 ]]; then
  echo "▸ KNOWN_RED sem issue aberta — corrija antes de rodar:" >&2
  printf '   - %s\n' "${fossil[@]}" >&2
  echo "conserte a suíte e mova-a para GATE_SUITES, ou aponte a entrada para a issue aberta que a rastreia." >&2
  exit 1
fi

# Guarda 5 (ver o cabeçalho): "tabela papel PRIVILÉGIO", uma linha por concessão,
# na ordem de bytes que o `comm` espera.
api_grants() {
  docker exec "${CONTAINER}" psql -U postgres -d "${SUPABASE_DB_NAME:-postgres}" -X -qAt -c "
    SELECT concat_ws(' ', c.relname, papel, privilegio) COLLATE \"C\"
    FROM pg_class c,
      unnest(ARRAY['anon', 'authenticated', 'service_role']) papel,
      unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) privilegio
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
      AND has_table_privilege(papel, c.oid, privilegio)
    ORDER BY 1" && return
  echo "não deu para ler os privilégios das tabelas em ${CONTAINER}" >&2
  return 1
}
grants_before="$(api_grants)" || exit 2

if [[ ${#SELECTED[@]} -eq 0 ]]; then
  echo "▸ suítes de contrato do banco (varredura completa)"
else
  echo "▸ suítes de contrato do banco: ${SELECTED[*]}"
fi

for s in "${PGTAP_SUITES[@]}"; do
  selected "$s" && run_suite gate "$s" run_pgtap "$s"
done
for s in "${GATE_SUITES[@]}"; do
  selected "$s" && run_suite gate "$s" run_psql "$s"
done
for index in "${!KNOWN_RED[@]}"; do
  s="${KNOWN_RED[index]%%:*}"
  selected "$s" && run_suite "${KNOWN_RED[index]#*:}" "$s" run_psql "$s"
done
if selected frontend_integration; then
  run_suite gate frontend_integration npx vitest run --config vitest.db.config.ts
fi
# Contrato do llm_runner em `llm_runs` (#674), pytest contra este mesmo stack.
if selected backend_integration; then
  run_suite gate backend_integration bash scripts/run-backend-integration.sh
fi

echo "────────────────────────────────────────"
printf 'PASS=%d  FAIL(gate)=%d  RED*(conhecida)=%d  VERDE(promover)=%d\n' \
  "${#pass[@]}" "${#fail_gate[@]}" "${#fail_known[@]}" "${#promote[@]}"

if [[ ${#fail_known[@]} -gt 0 ]]; then
  echo "RED* (não bloqueia; rastreada em issue): ${fail_known[*]}"
fi

status=0
if [[ ${#promote[@]} -gt 0 ]]; then
  echo "PROMOVER: ${promote[*]} ficou(ram) verde(s) — mova de KNOWN_RED para GATE_SUITES." >&2
  status=1
fi
if [[ ${#fail_gate[@]} -gt 0 ]]; then
  echo "FALHOU: ${fail_gate[*]}"
  status=1
fi
grants_after="$(api_grants)" || exit 2
lost="$(LC_ALL=C comm -23 <(echo "$grants_before") <(echo "$grants_after"))"
if [[ -n "$lost" ]]; then
  echo "PRIVILÉGIO PERDIDO: alguma suíte commitou um REVOKE; o app passa a receber 403 nesta pilha:" >&2
  sed 's/^/   - /' <<<"$lost" >&2
  status=1
fi
if [[ ${status} -eq 0 && ${#SELECTED[@]} -gt 0 ]]; then
  echo "OK: as suítes pedidas passaram (execução parcial)."
elif [[ ${status} -eq 0 ]]; then
  echo "OK: todas as suítes de gate passaram."
fi
exit ${status}
