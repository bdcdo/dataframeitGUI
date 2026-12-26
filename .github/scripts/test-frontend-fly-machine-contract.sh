#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
checker="$repo_root/.github/scripts/check-frontend-fly-machines.sh"
workflow="$repo_root/.github/workflows/frontend-fly-deploy.yml"
fly_config="$repo_root/frontend/fly.toml"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
mkdir -p "$tmp_dir/bin"

cat >"$tmp_dir/bin/flyctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

case "${1:-} ${2:-}" in
  "machine list")
    # MACHINES_SEQ_FILE: uma listagem por linha, uma por chamada; a última se repete.
    if [[ -n "${MACHINES_SEQ_FILE:-}" ]]; then
      echo x >>"$LIST_COUNT"
      n=$(wc -l <"$LIST_COUNT")
      total=$(wc -l <"$MACHINES_SEQ_FILE")
      ((n <= total)) || n=$total
      sed -n "$((n))p" "$MACHINES_SEQ_FILE"
    elif [[ -s "$STARTED_LOG" && -n "${MACHINES_AFTER_START_JSON:-}" ]]; then
      printf '%s' "$MACHINES_AFTER_START_JSON"
    else
      printf '%s' "$MACHINES_JSON"
    fi
    ;;
  "machine start") echo "${3:-}" >>"$STARTED_LOG" ;;
  "checks list")
    # CHECKS_SEQ: uma resposta por linha, uma por leitura; a última se repete.
    if [[ -n "${CHECKS_SEQ:-}" ]]; then
      n=$(($(wc -l <"$CHECKS_COUNT") + 1))
      echo x >>"$CHECKS_COUNT"
      total=$(printf '%s\n' "$CHECKS_SEQ" | wc -l)
      ((n <= total)) || n=$total
      printf '%s\n' "$CHECKS_SEQ" | sed -n "${n}p"
    else
      printf '%s' "$CHECKS_JSON"
    fi
    ;;
  *) echo "flyctl inesperado: $*" >&2; exit 64 ;;
esac
EOF
chmod +x "$tmp_dir/bin/flyctl"
cat >"$tmp_dir/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$tmp_dir/bin/sleep"

# O id é parametrizado porque CHECKS_JSON é indexado por id: com dois elementos
# de id igual, o caso "uma Machine saudável e outra não" seria indistinguível de
# "as duas saudáveis" e o teste de health passaria a ser vácuo.
#
# autostop/autostart sao emitidos como JSON cru porque o mesmo campo aceita
# string ("suspend", "stop") e booleano (false para "off"); cada caso passa a
# forma literal que o flyctl devolveria.
machine() {
  local id="${1:-machine-1}"
  local state="${2:-started}"
  local region="${3:-gru}"
  local cpu_kind="${4:-shared}"
  local cpus="${5:-1}"
  local memory_mb="${6:-1024}"
  local autostop="${7:-\"stop\"}"
  local autostart="${8:-true}"
  printf '{"id":"%s","state":"%s","region":"%s","config":{"guest":{"cpu_kind":"%s","cpus":%s,"memory_mb":%s},"services":[{"internal_port":3000,"autostop":%s,"autostart":%s}]}}' \
    "$id" "$state" "$region" "$cpu_kind" "$cpus" "$memory_mb" "$autostop" "$autostart"
}

machines() {
  local IFS=','
  printf '[%s]' "$*"
}

# Mapa machine_id -> checks, na forma que `flyctl checks list --json` devolve.
checks_for() {
  local out='{}' id
  for id in "$@"; do
    out="$(jq -c --arg id "$id" \
      '.[$id] = [{"name":"servicecheck-00-http-3000","status":"passing"}]' <<<"$out")"
  done
  printf '%s' "$out"
}

run_checker() {
  : >"$tmp_dir/started"
  : >"$tmp_dir/checks-count"
  : >"$tmp_dir/list-count"
  env \
    LIST_COUNT="$tmp_dir/list-count" \
    CHECKS_COUNT="$tmp_dir/checks-count" \
    CHECKS_SEQ="${CHECKS_SEQ:-}" \
    "PATH=$tmp_dir/bin:$PATH" \
    STARTED_LOG="$tmp_dir/started" \
    MACHINES_JSON="$MACHINES_JSON" \
    MACHINES_AFTER_START_JSON="${MACHINES_AFTER_START_JSON:-}" \
    CHECKS_JSON="$CHECKS_JSON" \
    bash "$checker" "$1"
}

expect_failure() {
  if "$@" >/dev/null 2>&1; then
    echo "comando deveria ter falhado: $*" >&2
    exit 1
  fi
}

bash -n "$checker" "$0"

two_machines="$(machines "$(machine machine-1)" "$(machine machine-2)")"
two_healthy="$(checks_for machine-1 machine-2)"

# Preflight aceita 0..2: o `flyctl scale count 2` do workflow roda depois dele e
# converge, então recusar 1 impediria o deploy de se auto-curar depois de perder
# uma Machine. Acima do contrato, recusa.
CHECKS_JSON='{}'
MACHINES_JSON='[]'
run_checker pre >/dev/null
MACHINES_JSON="$(machines "$(machine machine-1)")"
run_checker pre >/dev/null
MACHINES_JSON="$two_machines"
run_checker pre >/dev/null
MACHINES_JSON="$(machines "$(machine machine-1)" "$(machine machine-2)" "$(machine machine-3)")"
expect_failure run_checker pre
MACHINES_JSON='{"unexpected":"shape"}'
expect_failure run_checker pre
# Machine fora de gru dentro do teto de contagem: o preflight não pode aprovar.
# O `flyctl scale count` é escopado em --region gru, então 1 em gru + 1 fora
# passaria pela contagem (2 <= 2) e a escala levaria o total a 3 — divergência
# criada depois do gate, que então travaria todo deploy seguinte.
MACHINES_JSON="$(machines "$(machine machine-1)" "$(machine machine-2 started iad)")"
expect_failure run_checker pre
MACHINES_JSON="$(machines "$(machine machine-1 started iad)")"
expect_failure run_checker pre

MACHINES_JSON="$two_machines"
CHECKS_JSON="$two_healthy"
run_checker pre >/dev/null
run_checker post >/dev/null

# Cardinalidade: uma só deixou de bastar (#664), três também não.
MACHINES_JSON="$(machines "$(machine machine-1)")"
CHECKS_JSON="$(checks_for machine-1)"
expect_failure run_checker post
MACHINES_JSON="$(machines "$(machine machine-1)" "$(machine machine-2)" "$(machine machine-3)")"
CHECKS_JSON="$(checks_for machine-1 machine-2 machine-3)"
expect_failure run_checker post

# Forma inválida na SEGUNDA Machine: prova que a validação quantifica sobre
# todas em vez de inspecionar .[0].
CHECKS_JSON="$two_healthy"
for invalid_machine in \
  "$(machine machine-2 suspended)" \
  "$(machine machine-2 started iad)" \
  "$(machine machine-2 started gru performance)" \
  "$(machine machine-2 started gru shared 2)" \
  "$(machine machine-2 started gru shared 1 512)" \
  "$(machine machine-2 started gru shared 1 1024 false)" \
  "$(machine machine-2 started gru shared 1 1024 '"off"')" \
  "$(machine machine-2 started gru shared 1 1024 '"suspend"')" \
  "$(machine machine-2 started gru shared 1 1024 null)" \
  "$(machine machine-2 started gru shared 1 1024 false false)" \
  "$(machine machine-2 | jq -c '.config.services = []')" \
  "$(machine machine-2 | jq -c 'del(.config.services)')"
do
  MACHINES_JSON="$(machines "$(machine machine-1)" "$invalid_machine")"
  expect_failure run_checker post
done

# ...e o espelho na primeira, para que trocar .[0] por .[1] também seja pego.
for invalid_machine in \
  "$(machine machine-1 suspended)" \
  "$(machine machine-1 started iad)" \
  "$(machine machine-1 started gru shared 1 1024 '"suspend"')"
do
  MACHINES_JSON="$(machines "$invalid_machine" "$(machine machine-2)")"
  expect_failure run_checker post
done

# O stop legado (true) também é "stop" na config aplicada.
MACHINES_JSON="$(machines "$(machine machine-1 started gru shared 1 1024 true)" "$(machine machine-2)")"
run_checker post >/dev/null

# Sob demanda: Machine parada depois do deploy é ligada pelo postflight, e só
# ela, antes de conferir forma e health.
MACHINES_JSON="$(machines "$(machine machine-1)" "$(machine machine-2 stopped)")"
MACHINES_AFTER_START_JSON="$two_machines"
CHECKS_JSON="$two_healthy"
run_checker post >/dev/null
[[ "$(cat "$tmp_dir/started")" == "machine-2" ]] || { echo "o postflight devia ligar só a machine-2: $(cat "$tmp_dir/started")" >&2; exit 1; }
# Se ela não subir, o postflight reprova.
MACHINES_AFTER_START_JSON="$MACHINES_JSON"
expect_failure run_checker post
unset MACHINES_AFTER_START_JSON

# O proxy para uma Machine ociosa no meio da espera. Já aprovada, ela continua
# aprovada; parada antes de passar, o postflight a liga de novo e espera.
MACHINES_JSON="$two_machines"
CHECKS_SEQ="$(checks_for machine-1)
$(checks_for machine-2)"
MACHINES_AFTER_START_JSON=""
run_checker post >/dev/null
[[ ! -s "$tmp_dir/started" ]] || { echo "Machine já aprovada não deve ser religada: $(cat "$tmp_dir/started")" >&2; exit 1; }
# machine-2 parada por ociosidade antes de passar: é religada e aprovada.
MACHINES_JSON="$two_machines"
MACHINES_AFTER_START_JSON="$two_machines"
loop_list="$(machines "$(machine machine-1)" "$(machine machine-2 stopped)")"
CHECKS_SEQ="$(checks_for machine-1)
$(checks_for machine-1 machine-2)"
# A primeira listagem (forma) vê as duas iniciadas; a do laço vê machine-2 parada.
cat >"$tmp_dir/bin/flyctl-list-seq" <<EOF2
$two_machines
$loop_list
EOF2
MACHINES_SEQ_FILE="$tmp_dir/bin/flyctl-list-seq" run_checker post >/dev/null
[[ "$(cat "$tmp_dir/started")" == "machine-2" ]] || { echo "o postflight devia religar a machine-2: $(cat "$tmp_dir/started")" >&2; exit 1; }
# Sem nunca passar, reprova mesmo religada.
CHECKS_SEQ="$(checks_for machine-1)"
MACHINES_SEQ_FILE="$tmp_dir/bin/flyctl-list-seq" expect_failure run_checker post
unset CHECKS_SEQ MACHINES_AFTER_START_JSON

# Health por id. O caso decisivo é o mapa que cobre só a primeira Machine: é o
# único que reprova uma implementação que leia o id de .[0] e nunca olhe a
# segunda.
MACHINES_JSON="$two_machines"
CHECKS_JSON="$(checks_for machine-1)"
expect_failure run_checker post
CHECKS_JSON='{}'
expect_failure run_checker post
CHECKS_JSON="$(jq -c '.["machine-2"] = []' <<<"$two_healthy")"
expect_failure run_checker post
CHECKS_JSON="$(jq -c '.["machine-2"] = [{"name":"servicecheck-00-http-3000","status":"critical"}]' <<<"$two_healthy")"
expect_failure run_checker post
CHECKS_JSON="$(jq -c '.["machine-1"] = [{"name":"servicecheck-00-http-3000","status":"critical"}]' <<<"$two_healthy")"
expect_failure run_checker post

ruby -ryaml -e '
  workflow = YAML.safe_load(File.read(ARGV.fetch(0)), aliases: true)
  trigger = workflow["on"] || workflow[true]
  paths = trigger.fetch("push").fetch("paths")
  abort("mudança no checker precisa disparar o workflow") unless paths.include?(".github/scripts/check-frontend-fly-machines.sh")
  steps = workflow.fetch("jobs").fetch("deploy").fetch("steps")
  runs = steps.filter_map { |step| step["run"] }
  pre = runs.index { |run| run.include?("check-frontend-fly-machines.sh pre") }
  scale = runs.index { |run| run.include?("flyctl scale count 2") }
  deploy = runs.index { |run| run.include?("flyctl deploy") }
  post = runs.index { |run| run.include?("check-frontend-fly-machines.sh post") }
  # O scale fica entre preflight e deploy: `flyctl deploy` não cria a segunda
  # Machine sozinho, e `scale count` destrói excedentes — antes do preflight,
  # apagaria a divergência que ele existe para recusar.
  abort("workflow sem ordem preflight -> scale -> deploy -> postflight") unless pre && scale && deploy && post && pre < scale && scale < deploy && deploy < post
  # Os argumentos do scale carregam efeito em produção e por isso são asseridos
  # um a um: sem `--yes` o comando pede confirmação e o job morre (runner do
  # GitHub não tem TTY); sem `-a` explícito, o mesmo passo escalaria o app da
  # API; sem `--region`, a Machine nova nasce onde o scheduler decidir, e o
  # postflight exige gru.
  scale_run = runs.fetch(scale)
  ["--region gru", "--yes", "-a gui-analise-sistematica-frontend"].each do |arg|
    abort("passo de escala sem #{arg}") unless scale_run.include?(arg)
  end
  # --ha=false trava a cardinalidade em 1 do lado do flyctl e reintroduziria o
  # ponto único de falha do #664 sem tocar em nada que os outros gates leem.
  abort("--ha=false trava a cardinalidade em 1") if runs.any? { |run| run.include?("--ha=false") }
' "$workflow"

# Contrato estático do fly.toml, conferido bloco a bloco sobre o TOML parseado
# (regras e porquês em fly-toml-contract.py, compartilhado com o contrato do
# backend): o arquivo documenta em prosa valores que estas asserções rejeitam,
# então a diretiva só conta como chave do bloco que ela nomeia. `[[vm]]` tem de
# ser um só e ter só estas chaves.
#
# O modo sob demanda é asserido aqui, e não só documentado no fly.toml: "stop"
# com duas Machines (#644, #664), nunca "suspend", que voltou com o relógio
# parado em 2026-11-03 (#837). Mudar de modo tem que passar por esta lista e
# pela busca de auto_stop_machines em todo bloco.
expected_directives=(
  '[deploy] strategy = "bluegreen"'
  '[http_service] auto_stop_machines = "stop"'
  '[http_service] auto_start_machines = true'
  '[http_service] min_machines_running = 0'
  '[[vm]] size = "shared-cpu-1x"'
  '[[vm]] memory = "1gb"'
)

check_fly_config() {
  uv run --quiet "$repo_root/.github/scripts/fly-toml-contract.py" "$1" "${expected_directives[@]}"
}

# Caso vermelho do contrato: reprova, e pela mensagem do contrato
# ("<arquivo>: ..."), para que um traceback do script não passe por recusa.
expect_contract_failure() {
  local output
  if output="$(check_fly_config "$1" 2>&1)"; then
    echo "o contrato deveria reprovar $1" >&2
    exit 1
  fi
  [[ $output == "$1: "* ]] || { printf 'o contrato reprovou %s sem a própria mensagem:\n%s\n' "$1" "$output" >&2; exit 1; }
}

check_fly_config "$fly_config"

# Casos vermelhos de cada diretiva. As regras que não dependem deste arquivo
# (tipo, [[vm]] a mais e seus aliases, scale-to-zero em outro bloco, TOML
# inválido, `#` dentro de string) estão em test-fly-toml-contract.sh. O awk
# acha a linha da diretiva normalizando-a (sem comentário e sem indentação;
# nenhuma diretiva esperada tem `#`).
mutated_config="$tmp_dir/fly.toml"
for entry in "${expected_directives[@]}"; do
  directive="${entry#* }"
  line="$(awk -v d="$directive" '{ t = $0; sub(/#.*/, "", t); gsub(/^[[:space:]]+|[[:space:]]+$/, "", t) } t == d { print NR; exit }' "$fly_config")"
  [[ -n $line ]] || { echo "$fly_config sem a linha $directive" >&2; exit 1; }
  # A diretiva que sobra só num comentário reprova (um grep de substring a
  # aprovaria)...
  sed "${line}s/^/# /" "$fly_config" >"$mutated_config"
  expect_contract_failure "$mutated_config"
  # ...e a que sai do bloco certo também: aqui ela vai para a raiz do arquivo,
  # onde o Fly não a lê, e a linha continua idêntica.
  { printf '%s\n' "$directive"; sed "${line}d" "$fly_config"; } >"$mutated_config"
  expect_contract_failure "$mutated_config"
done

echo "Contrato de Machines do frontend validado."
