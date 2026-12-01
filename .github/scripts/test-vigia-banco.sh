#!/usr/bin/env bash
# Contrato do workflow db-vigia.yml e comportamento do vigia-banco-issue.sh,
# com um `gh` falso que registra cada chamada.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
workflow="$repo_root/.github/workflows/db-vigia.yml"
notifier="$repo_root/.github/scripts/vigia-banco-issue.sh"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

bash -n "$notifier"

# GitHub expressions são comparadas como strings literais do YAML.
# shellcheck disable=SC2016
ruby -ryaml -e '
  workflow = YAML.safe_load(File.read(ARGV.fetch(0)), aliases: true)
  trigger = workflow["on"] || workflow[true]
  crons = trigger.fetch("schedule").map { |s| s.fetch("cron") }
  jobs = workflow.fetch("jobs")
  abort("o vigia deve ter os jobs health e invariants") unless jobs.keys.sort == %w[health invariants]

  # Cada job roda no próprio cron e no dispatch; um cron que nenhum `if:`
  # cita deixaria a verificação sem agenda, em silêncio.
  expected = {
    "health" => ["13 * * * *", "invariantes"],
    "invariants" => ["41 9 * * *", "saude"],
  }
  abort("crons do vigia mudaram sem atualizar o teste: #{crons}") unless crons.sort == expected.values.map(&:first).sort
  expected.each do |name, (cron, other)|
    job = jobs.fetch(name)
    want = "github.event.schedule == \u0027#{cron}\u0027 || (github.event_name == \u0027workflow_dispatch\u0027 && inputs.verificacao != \u0027#{other}\u0027)"
    abort("#{name}: condição de agenda inesperada: #{job["if"]}") unless job["if"] == want
    abort("#{name}: permissões devem ser contents: read e issues: write") unless job.fetch("permissions") == { "contents" => "read", "issues" => "write" }

    steps = job.fetch("steps")
    check = steps.find { |s| s["id"] == "check" } or abort("#{name}: falta o passo de id check")
    # Sem `shell: bash` o Actions roda `bash -e` sem pipefail, e o `tee`
    # transformaria a falha do vigia em sucesso.
    abort("#{name}: o passo check precisa de shell: bash (pipefail)") unless check["shell"] == "bash"
    abort("#{name}: o passo check precisa gravar o relatório") unless check.fetch("run").include?("| tee \"$RUNNER_TEMP/relatorio.txt\"")
    abort("#{name}: concorrência deve ser uma passada por vez, sem cancelar") unless job.dig("concurrency", "cancel-in-progress") == false && job.dig("concurrency", "group").to_s.start_with?("db-vigia-")

    alert = steps.find { |s| s.fetch("run", "").include?("vigia-banco-issue.sh") } or abort("#{name}: falta o passo de alerta")
    abort("#{name}: o alerta deve sair de qualquer falha do job, inclusive antes de medir") unless alert["if"] == "failure()"
    abort("#{name}: o alerta deve usar o token do workflow") unless alert.fetch("env") == { "GH_TOKEN" => "${{ github.token }}" }
    # Um segredo por job, e só o que ele usa.
    secrets = steps.flat_map { |s| s.fetch("env", {}).values }.grep(/secrets\./)
    want_secret = name == "health" ? "SUPABASE_ACCESS_TOKEN" : "SUPABASE_SERVICE_ROLE_KEY"
    abort("#{name}: segredos inesperados: #{secrets}") unless secrets == ["${{ secrets.#{want_secret} }}"]
  end

  # Saúde: a leitura da passada anterior vem do cache e volta para ele com
  # a mesma chave e o mesmo arquivo que o script recebe em --estado.
  steps = jobs.fetch("health").fetch("steps")
  restore = steps.find { |s| s.fetch("uses", "").start_with?("actions/cache/restore@") } or abort("health: falta restaurar o estado")
  save = steps.find { |s| s.fetch("uses", "").start_with?("actions/cache/save@") } or abort("health: falta guardar o estado")
  check = steps.find { |s| s["id"] == "check" }
  state = "${{ runner.temp }}/db-health-estado.json"
  abort("health: restore e save devem usar o mesmo arquivo de estado") unless [restore, save].all? { |s| s.dig("with", "path") == state }
  abort("health: restore deve pegar a mais recente pelo prefixo") unless restore.dig("with", "restore-keys") == "db-health-estado-"
  abort("health: save deve usar chave nova por execução") unless save.dig("with", "key") == restore.dig("with", "key") && save.dig("with", "key").include?("github.run_id")
  abort("health: o script deve receber o arquivo de estado") unless check.fetch("run").include?("--estado \"$RUNNER_TEMP/db-health-estado.json\"")
  abort("health: o estado deve ser salvo mesmo quando a passada reprova") unless save["if"] == "always() && steps.check.outcome != \u0027skipped\u0027"
  abort("health: ordem restore, check, save") unless steps.index(restore) < steps.index(check) && steps.index(check) < steps.index(save)
' "$workflow"

mkdir -p "$tmp_dir/bin"
cat >"$tmp_dir/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count="$(($(cat "$CAPTURE_DIR/count" 2>/dev/null || echo 0) + 1))"
echo "$count" >"$CAPTURE_DIR/count"
call="$CAPTURE_DIR/call-$count"
mkdir -p "$call"
printf '%s\n' "$@" >"$call/args"
previous=""
for arg in "$@"; do
  if [[ "$previous" == "--body-file" ]]; then
    cp "$arg" "$call/body"
  fi
  previous="$arg"
done
if [[ "${1:-} ${2:-}" == "issue list" ]]; then
  printf '%s' "${GH_LIST_OUTPUT:-}"
fi
EOF
chmod +x "$tmp_dir/bin/gh"

reset_capture() {
  rm -rf "$tmp_dir/capture"
  mkdir -p "$tmp_dir/capture"
}

common_env=(
  "PATH=$tmp_dir/bin:$PATH"
  "CAPTURE_DIR=$tmp_dir/capture"
  "GITHUB_REPOSITORY=bdcdo/dataframeitGUI"
  "GITHUB_REPOSITORY_OWNER=bdcdo"
  "GITHUB_SERVER_URL=https://github.com"
  "GITHUB_RUN_ID=456"
)
title='[Vigia do banco] saúde do Postgres'
report="$tmp_dir/relatorio.txt"
printf 'Saúde do Postgres: FALHA\n\nFALHA  taxa de rollback: 1.695,00 rollback/s\n' >"$report"

# Sem alerta aberto: cria issue atribuída ao dono, com relatório e execução.
reset_capture
env "${common_env[@]}" GH_LIST_OUTPUT= bash "$notifier" "$title" "$report" >/dev/null
calls="$tmp_dir/capture"
grep -Fxq 'list' "$calls/call-1/args"
grep -Fxq '[.[] | select(.title == env.ALERT_TITLE)][0].number // empty' "$calls/call-1/args"
grep -Fxq 'create' "$calls/call-2/args"
grep -Fxq "$title" "$calls/call-2/args"
grep -Fxq 'bdcdo' "$calls/call-2/args"
grep -Fq 'FALHA  taxa de rollback: 1.695,00 rollback/s' "$calls/call-2/body"
grep -Fq 'https://github.com/bdcdo/dataframeitGUI/actions/runs/456' "$calls/call-2/body"
grep -Fq 'docs/DATABASE.md' "$calls/call-2/body"
test ! -e "$calls/call-3"

# Alerta do mesmo tipo já aberto: comenta nele, sem abrir outro.
reset_capture
env "${common_env[@]}" GH_LIST_OUTPUT=812 bash "$notifier" "$title" "$report" >/dev/null
grep -Fxq 'comment' "$calls/call-2/args"
grep -Fxq '812' "$calls/call-2/args"
grep -Fq 'FALHA  taxa de rollback' "$calls/call-2/body"
if grep -Fq 'docs/DATABASE.md' "$calls/call-2/body"; then
  echo "o comentário não deve repetir o cabeçalho da issue" >&2
  exit 1
fi
test ! -e "$calls/call-3"

# Passo que falhou antes de medir (relatório vazio) ainda alerta, dizendo isso.
reset_capture
: >"$tmp_dir/vazio.txt"
env "${common_env[@]}" GH_LIST_OUTPUT= bash "$notifier" "$title" "$tmp_dir/vazio.txt" >/dev/null
grep -Fq 'sem relatório: o passo falhou antes de medir' "$calls/call-2/body"

# Sem argumentos: uso, sem chamar o gh.
reset_capture
if env "${common_env[@]}" bash "$notifier" >/dev/null 2>&1; then
  echo "o notificador deveria recusar chamada sem argumentos" >&2
  exit 1
fi
test ! -e "$calls/call-1"

echo "Validação do vigia do banco passou."
