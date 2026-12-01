#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
vigia="$repo_root/.github/scripts/fly-vigia.sh"
workflow="$repo_root/.github/workflows/fly-vigia.yml"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
mkdir -p "$tmp_dir/bin"

# O flyctl falso registra toda chamada que muda produção em $CALLS_LOG; é o que
# os casos asserem. `machine list` devolve MACHINES_JSON na primeira chamada e
# MACHINES_AFTER_PROBE_JSON (quando dado) nas seguintes, para simular a Machine
# que segue sem iniciar depois da sonda e a lista que muda ou falha na
# releitura do conserto. `machine start` falha para os ids em
# START_FAILS (separados por espaço), a forma da Machine presa de 2026-08-10,
# cujo start voltava "insufficient CPUs available", e para os ids em
# START_FAILS_OTHER com START_OTHER_MESSAGE, a forma de um erro da API ou de
# lease ocupado, em que a Machine pode estar saudável.
#
# Com MACHINES_STATE (arquivo com a lista), o flyctl falso guarda estado entre
# as passadas: `machine list` lê o arquivo, `machine clone` acrescenta uma
# Machine iniciada com o nome do `--name`, o último argumento, e `machine
# destroy` tira a Machine da lista, menos as de DESTROY_FAILS, para as quais
# falha sem mudar nada. CLONE_BREAKS dá o nome de uma Machine que passa a
# "failed" quando qualquer clone é feito, para simular o estado que muda no
# meio do conserto.
cat >"$tmp_dir/bin/flyctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

case "${1:-} ${2:-}" in
  "machine list")
    if [[ -n "${MACHINES_STATE:-}" ]]; then
      cat "$MACHINES_STATE"
      exit 0
    fi
    count_file="$CALLS_LOG.list"
    count="$(cat "$count_file" 2>/dev/null || echo 0)"
    echo "$((count + 1))" >"$count_file"
    if [[ "$count" -gt 0 && -n "${MACHINES_AFTER_PROBE_JSON:-}" ]]; then
      printf '%s' "$MACHINES_AFTER_PROBE_JSON"
    else
      printf '%s' "$MACHINES_JSON"
    fi
    ;;
  "machine start")
    echo "$*" >>"$CALLS_LOG"
    for failing in ${START_FAILS:-}; do
      if [[ "$3" == "$failing" ]]; then
        echo "could not reserve resource for machine: insufficient CPUs available" >&2
        exit 1
      fi
    done
    for failing in ${START_FAILS_OTHER:-}; do
      if [[ "$3" == "$failing" ]]; then
        echo "$START_OTHER_MESSAGE" >&2
        exit 1
      fi
    done
    ;;
  "machine clone")
    echo "$*" >>"$CALLS_LOG"
    if [[ -n "${MACHINES_STATE:-}" ]]; then
      serial="$(($(cat "$MACHINES_STATE.serial" 2>/dev/null || echo 0) + 1))"
      echo "$serial" >"$MACHINES_STATE.serial"
      name="${*: -1}"
      jq -c --arg id "clone$serial" --arg name "$name" --arg breaks "${CLONE_BREAKS:-}" \
        'map(if .name == $breaks then .state = "failed" else . end)
         + [{id: $id, name: $name, state: "started", region: "gru", events: []}]' \
        "$MACHINES_STATE" >"$MACHINES_STATE.tmp"
      mv "$MACHINES_STATE.tmp" "$MACHINES_STATE"
    fi
    ;;
  "machine destroy")
    echo "$*" >>"$CALLS_LOG"
    for failing in ${DESTROY_FAILS:-}; do
      if [[ "$3" == "$failing" ]]; then
        echo "failed to destroy machine: 503 Service Unavailable" >&2
        exit 1
      fi
    done
    if [[ -n "${MACHINES_STATE:-}" ]]; then
      jq -c --arg id "$3" 'map(select(.id != $id))' "$MACHINES_STATE" >"$MACHINES_STATE.tmp"
      mv "$MACHINES_STATE.tmp" "$MACHINES_STATE"
    fi
    ;;
  *) echo "flyctl inesperado: $*" >&2; exit 64 ;;
esac
EOF
# O curl falso responde conforme PROBE_OK; com PROBE_OK_FROM_CALL, passa a
# responder a partir dessa chamada, para simular a app que volta entre a
# primeira sonda e a segunda. A requisição presa a uma Machine
# (fly-force-instance-id) é a da conferência do relógio: fica registrada em
# $CALLS_LOG.clock e devolve o health com `server_time` deslocado em CLOCK_SKEW
# segundos para os ids em SKEWED_IDS, ou HEALTH_BODY quando dado.
cat >"$tmp_dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == fly-force-instance-id:* ]]; then
    id="${arg#fly-force-instance-id: }"
    echo "$id" >>"$CALLS_LOG.clock"
    if [[ -n "${HEALTH_BODY:-}" ]]; then
      printf '%s' "$HEALTH_BODY"
      exit 0
    fi
    skew=0
    for skewed in ${SKEWED_IDS:-}; do
      [[ "$id" == "$skewed" ]] && skew="$CLOCK_SKEW"
    done
    printf '{"status":"ok","server_time":%s}' "$(($(date +%s) + skew))"
    exit 0
  fi
done
echo "curl" >>"$CALLS_LOG.curl"
if [[ -n "${PROBE_OK_FROM_CALL:-}" ]]; then
  (($(wc -l <"$CALLS_LOG.curl") >= PROBE_OK_FROM_CALL))
else
  [[ "${PROBE_OK:-1}" == "1" ]]
fi
EOF
cat >"$tmp_dir/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$tmp_dir/bin/flyctl" "$tmp_dir/bin/curl" "$tmp_dir/bin/sleep"

now_ms="$(($(date +%s) * 1000))"
minutes_ago() { echo "$((now_ms - $1 * 60 * 1000))"; }

# exit_event sem requested_stop reproduz o abort do Node de 2026-11-01; o
# terceiro argumento força requested_stop=true, a forma de deploy e escala.
exit_event() {
  local at="$1" requested="${2:-}"
  if [[ -n "$requested" ]]; then
    printf '{"type":"exit","status":"stopped","timestamp":%s,"request":{"exit_event":{"exit_code":0,"requested_stop":true}}}' "$at"
  else
    printf '{"type":"exit","status":"stopped","timestamp":%s,"request":{"exit_event":{"exit_code":134}}}' "$at"
  fi
}

machine() {
  local id="$1" state="${2:-started}" events="${3:-}"
  printf '{"id":"%s","name":"nome-%s","state":"%s","region":"gru","events":[%s]}' "$id" "$id" "$state" "$events"
}

machines() {
  local IFS=','
  printf '[%s]' "$*"
}

# A saída do job (stdout e stderr) fica em $CALLS_LOG.out e o summary em
# $CALLS_LOG.summary, para os casos que asserem o diagnóstico.
run_vigia() {
  rm -f "$CALLS_LOG.list" "$CALLS_LOG.curl" "$CALLS_LOG.clock" "$CALLS_LOG.summary"
  : >"$CALLS_LOG"
  env \
    "PATH=$tmp_dir/bin:$PATH" \
    CALLS_LOG="$CALLS_LOG" \
    GITHUB_STEP_SUMMARY="$CALLS_LOG.summary" \
    MACHINES_JSON="$MACHINES_JSON" \
    MACHINES_AFTER_PROBE_JSON="${MACHINES_AFTER_PROBE_JSON:-}" \
    MACHINES_STATE="${MACHINES_STATE:-}" \
    DESTROY_FAILS="${DESTROY_FAILS:-}" \
    CLONE_BREAKS="${CLONE_BREAKS:-}" \
    PROBE_OK="${PROBE_OK:-1}" \
    PROBE_OK_FROM_CALL="${PROBE_OK_FROM_CALL:-}" \
    START_FAILS="${START_FAILS:-}" \
    START_FAILS_OTHER="${START_FAILS_OTHER:-}" \
    START_OTHER_MESSAGE="${START_OTHER_MESSAGE:-}" \
    SKEWED_IDS="${SKEWED_IDS:-}" \
    CLOCK_SKEW="${CLOCK_SKEW:-0}" \
    HEALTH_BODY="${HEALTH_BODY:-}" \
    bash "$vigia" app-teste https://app.test/health "$@"
}

expect_success() {
  if ! run_vigia "$@" >"$CALLS_LOG.out" 2>&1; then
    echo "vigia deveria ter passado: $*" >&2
    exit 1
  fi
}

expect_failure() {
  if run_vigia "$@" >"$CALLS_LOG.out" 2>&1; then
    echo "vigia deveria ter falhado: $*" >&2
    exit 1
  fi
}

assert_contains() {
  local file="$1" expected="$2"
  if ! grep -Fq -- "$expected" "$file"; then
    printf '%s sem o trecho esperado: %s\nobtido:\n%s\n' "$file" "$expected" "$(cat "$file" 2>/dev/null)" >&2
    exit 1
  fi
}

assert_calls() {
  local expected="$1" actual
  actual="$(cat "$CALLS_LOG")"
  if [[ "$actual" != "$expected" ]]; then
    printf 'chamadas ao flyctl divergentes\nesperado:\n%s\nobtido:\n%s\n' "$expected" "$actual" >&2
    exit 1
  fi
}

assert_no_probe() {
  if [[ -s "$CALLS_LOG.curl" ]]; then
    echo "o modo sem sonda não pode acordar a app" >&2
    exit 1
  fi
}

# O conserto termina com a sonda que diz se o health voltou.
assert_probe_after_repair() {
  assert_contains "$CALLS_LOG.summary" "depois do conserto"
  if [[ ! -s "$CALLS_LOG.curl" ]]; then
    echo "o conserto tem de terminar com a sonda" >&2
    exit 1
  fi
}

CALLS_LOG="$tmp_dir/calls"
bash -n "$vigia" "$0"

recent_loop="$(exit_event "$(minutes_ago 2)"),$(exit_event "$(minutes_ago 5)"),$(exit_event "$(minutes_ago 9)")"

# Saudável, pausada ou parada sem crash: nada a fazer, e sem sonda nada toca a app.
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2 suspended)" "$(machine m3 stopped)")"
expect_success
assert_calls ""
assert_no_probe

# Estado failed: recria.
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2 failed)")"
expect_failure
assert_calls "machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"
assert_probe_after_repair

# Crash em loop que esgotou os restarts (Machine "stopped") na SEGUNDA
# Machine: recria, e prova que a regra olha todas, não só .[0].
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2 stopped "$recent_loop")")"
expect_failure
assert_calls "machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"

# Os mesmos três crashes com a Machine "started": ela voltou a subir e pode
# estar no meio de uma run da API; o vigia não a derruba.
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2 started "$recent_loop")")"
expect_success
assert_calls ""

# Pausa e retomada no formato lido em produção, três vezes na janela, com a
# Machine suspensa: não é "exit", não é crash, nada a recriar.
suspend_cycle() {
  local at="$1"
  printf '{"type":"suspension","status":"suspending","source":"user","timestamp":%s},' "$at"
  printf '{"type":"suspension","status":"suspended","source":"flyd","timestamp":%s},' "$at"
  printf '{"type":"start","status":"starting","source":"proxy","timestamp":%s},' "$at"
  printf '{"type":"start","status":"started","source":"flyd","request":{},"timestamp":%s}' "$at"
}
suspend_resume="$(suspend_cycle "$(minutes_ago 2)"),$(suspend_cycle "$(minutes_ago 5)"),$(suspend_cycle "$(minutes_ago 9)")"
MACHINES_JSON="$(machines "$(machine m1 suspended "$suspend_resume")")"
expect_success
assert_calls ""

# Abaixo do limiar, fora da janela ou pedido por deploy: não é loop.
two_recent="$(exit_event "$(minutes_ago 2)"),$(exit_event "$(minutes_ago 5)")"
old_three="$(exit_event "$(minutes_ago 40)"),$(exit_event "$(minutes_ago 45)"),$(exit_event "$(minutes_ago 50)")"
requested_three="$(exit_event "$(minutes_ago 2)" requested),$(exit_event "$(minutes_ago 5)" requested),$(exit_event "$(minutes_ago 9)" requested)"
for events in "$two_recent" "$old_three" "$requested_three"; do
  MACHINES_JSON="$(machines "$(machine m1 started "$events")")"
  expect_success
  assert_calls ""
done

# Sonda verde: nada a fazer.
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2 suspended)")"
PROBE_OK=1
expect_success probe
assert_calls ""

# Sonda verde sem Machine iniciada, ou com a segunda listagem quebrada: o
# relógio não foi conferido, e isso reprova em vez de passar calado.
MACHINES_JSON="$(machines "$(machine m1 suspended)" "$(machine m2 stopped)")"
expect_failure probe
assert_calls ""
assert_contains "$CALLS_LOG.summary" "não foi possível listar Machines iniciadas"
MACHINES_JSON="$(machines "$(machine m1)")"
MACHINES_AFTER_PROBE_JSON="Error: 502 from API"
expect_failure probe
assert_calls ""
assert_contains "$CALLS_LOG.summary" "não foi possível listar Machines iniciadas"
unset MACHINES_AFTER_PROBE_JSON

# Relógio: cada Machine iniciada é conferida, presa pelo id, e só elas.
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2)" "$(machine m3 stopped)")"
expect_success probe
assert_calls ""
if [[ "$(paste -sd' ' "$CALLS_LOG.clock")" != "m1 m2" ]]; then
  echo "o relógio tem de ser conferido em m1 e m2, presas pelo id: $(cat "$CALLS_LOG.clock")" >&2
  exit 1
fi
# A forma de 2026-11-03: a SEGUNDA Machine com o relógio quase 11 h atrás.
# Falha e avisa, sem recriar nada. Um atraso dentro da folga passa, e o
# adiantado reprova como o atrasado.
SKEWED_IDS="m2"
for CLOCK_SKEW in -38996 120; do
  expect_failure probe
  assert_calls ""
  assert_contains "$CALLS_LOG.summary" "relógio da Machine m2 difere do runner"
done
CLOCK_SKEW=-5
expect_success probe
SKEWED_IDS=""
CLOCK_SKEW=0
# Health sem server_time (versão anterior da app) também reprova.
HEALTH_BODY='{"status":"ok"}'
expect_failure probe
assert_contains "$CALLS_LOG.summary" "não informou server_time"
unset HEALTH_BODY
# Sem sonda, o relógio não é conferido.
expect_success
if [[ -s "$CALLS_LOG.clock" ]]; then
  echo "o modo sem sonda não confere relógio" >&2
  exit 1
fi

# App sob demanda (autostop ligado + min_machines_running == 0): quando TODAS
# as Machines estão paradas/suspensas, o modo `probe` pula a sonda HTTP e o
# relógio para não acordar a app de hora em hora. Aceita tanto `"stop"` quanto
# booleano `true` (ambos emitidos pelo flyctl) e `min_machines_running` omitido.
on_demand_machine() {
  local id="$1" state="$2" autostop="${3:-\"stop\"}" min_running="${4:-0}" events="${5:-}" autostart="${6:-true}"
  if [[ "$min_running" == "omit" ]]; then
    printf '{"id":"%s","state":"%s","region":"gru","config":{"services":[{"internal_port":8000,"autostop":%s,"autostart":%s}]},"events":[%s]}' \
      "$id" "$state" "$autostop" "$autostart" "$events"
  else
    printf '{"id":"%s","state":"%s","region":"gru","config":{"services":[{"internal_port":8000,"autostop":%s,"autostart":%s,"min_machines_running":%s}]},"events":[%s]}' \
      "$id" "$state" "$autostop" "$autostart" "$min_running" "$events"
  fi
}

for MACHINES_JSON in \
  "$(machines "$(on_demand_machine m1 stopped '"stop"' 0)" "$(on_demand_machine m2 stopped '"stop"' 0)")" \
  "$(machines "$(on_demand_machine m1 stopped true omit)")" \
  "$(machines "$(on_demand_machine m1 suspended '"suspend"' 0)")"
do
  PROBE_OK=0
  expect_success probe
  assert_calls ""
  assert_no_probe
  if [[ -s "$CALLS_LOG.clock" ]]; then
    echo "sonda pulada sob demanda não pode conferir relógio" >&2
    exit 1
  fi
  assert_contains "$CALLS_LOG.summary" "paradas sob demanda"
done

# Sob demanda com 1 Machine iniciada e 1 parada: roda sonda e confere o relógio
# só da iniciada, sem acordar a parada.
MACHINES_JSON="$(machines "$(on_demand_machine m1 started '"stop"' 0)" "$(on_demand_machine m2 stopped '"stop"' 0)")"
PROBE_OK=1
expect_success probe
assert_calls ""
if [[ ! -s "$CALLS_LOG.curl" ]]; then
  echo "com Machine iniciada sob demanda, a sonda precisa rodar" >&2
  exit 1
fi
if [[ "$(paste -sd' ' "$CALLS_LOG.clock")" != "m1" ]]; then
  echo "só a Machine iniciada (m1) deve ter relógio conferido: $(cat "$CALLS_LOG.clock")" >&2
  exit 1
fi

# Sob demanda com todas paradas, mas crash em loop em m2: a sonda inicial é
# pulada, porém o conserto (clone + destroy) continua acontecendo.
MACHINES_JSON="$(machines "$(on_demand_machine m1 stopped '"stop"' 0)" "$(on_demand_machine m2 stopped '"stop"' 0 "$recent_loop")")"
PROBE_OK=1
expect_failure probe
assert_calls "machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"

# Sob demanda com todas paradas em `force-probe`: executa a sonda mesmo assim.
MACHINES_JSON="$(machines "$(on_demand_machine m1 stopped '"stop"' 0)")"
MACHINES_AFTER_PROBE_JSON="$(machines "$(on_demand_machine m1 started '"stop"' 0)")"
PROBE_OK=1
expect_success force-probe
if [[ ! -s "$CALLS_LOG.curl" ]]; then
  echo "force-probe precisa executar a sonda mesmo sob demanda" >&2
  exit 1
fi
unset MACHINES_AFTER_PROBE_JSON

# Fail-closed: `min_machines_running: 1`, `autostop: false` ou `autostart: false`
# com todas paradas NÃO são scale-to-zero saudável; a sonda precisa rodar.
for MACHINES_JSON in \
  "$(machines "$(on_demand_machine m1 stopped '"stop"' 1)")" \
  "$(machines "$(on_demand_machine m1 stopped false 0)")" \
  "$(machines "$(on_demand_machine m1 stopped '"stop"' 0 "" false)")"
do
  PROBE_OK=1
  expect_failure probe
  if [[ ! -s "$CALLS_LOG.curl" ]]; then
    echo "app fora de scale-to-zero precisa executar a sonda" >&2
    exit 1
  fi
done

# Restaura estado base para os cenários de sonda vermelha abaixo.
MACHINES_JSON="$(machines "$(machine m1)" "$(machine m2)" "$(machine m3 stopped)")"

# Sonda vermelha e uma Machine suspensa que recusa o start: é a presa.
PROBE_OK=0
MACHINES_AFTER_PROBE_JSON="$(machines "$(machine m1)" "$(machine m2 suspended)")"
START_FAILS="m2"
expect_failure probe
assert_calls "machine start m2 -a app-teste
machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"
START_FAILS=""

# Start recusado por erro da API ou por lease ocupado, sonda vermelha: a
# Machine pode estar saudável, e recriá-la derrubaria a app à toa. Avisa,
# falha e não recria nada; o stderr do flyctl chega ao log do job.
START_FAILS_OTHER="m2"
for START_OTHER_MESSAGE in \
  "failed to start: 503 Service Unavailable" \
  "Error: lease currently held by another process"
do
  expect_failure probe
  assert_calls "machine start m2 -a app-teste"
  assert_contains "$CALLS_LOG.out" "$START_OTHER_MESSAGE"
  assert_contains "$CALLS_LOG.summary" "não é capacidade do host"
done
START_FAILS_OTHER=""
unset START_OTHER_MESSAGE

# Start aceito e a segunda sonda verde (as três chamadas da primeira falham,
# a quarta responde): o start manual trouxe a app de volta. Nada recriado,
# mas o job falha, porque o proxy não religou a app sozinho.
PROBE_OK_FROM_CALL=4
expect_failure probe
assert_calls "machine start m2 -a app-teste"
assert_contains "$CALLS_LOG.summary" "health voltou depois do start manual"
unset PROBE_OK_FROM_CALL

# m1 de pé com health vermelho e m2 suspensa que inicia: a suspensa é a pausa
# legítima do tráfego baixo, não a causa. Avisa, falha e não recria nada.
expect_failure probe
assert_calls "machine start m2 -a app-teste"
assert_contains "$CALLS_LOG.summary" "defeito fora do host"

# As duas suspensas, os dois starts aceitos, sonda vermelha: é a forma de uma
# falha de rede do runner ou da borda. Não recria nada.
MACHINES_AFTER_PROBE_JSON="$(machines "$(machine m1 suspended)" "$(machine m2 suspended)")"
expect_failure probe
assert_calls "machine start m1 -a app-teste
machine start m2 -a app-teste"

# Sonda vermelha com todas iniciadas: nada a religar nem a recriar; avisa.
MACHINES_AFTER_PROBE_JSON="$(machines "$(machine m1)" "$(machine m2)")"
expect_failure probe
assert_calls ""
unset MACHINES_AFTER_PROBE_JSON
PROBE_OK=1

# Clone feito e destroy recusado (#839), com o estado guardado entre as
# passadas. A primeira avisa da Machine a mais. A segunda, com o destroy ainda
# recusado, não clona de novo: a app não ganha outra Machine a cada passada. A
# terceira, com o destroy aceito, tira a original; a quarta não acha o que
# fazer.
MACHINES_STATE="$tmp_dir/machines.json"
set_state() {
  machines "$@" >"$MACHINES_STATE"
  rm -f "$MACHINES_STATE.serial"
}
state_ids() { jq -r '[.[].id] | join(" ")' "$MACHINES_STATE"; }
assert_state() {
  if [[ "$(state_ids)" != "$1" ]]; then
    echo "Machines na app divergentes: esperado '$1', obtido '$(state_ids)'" >&2
    exit 1
  fi
}
set_state "$(machine m1)" "$(machine m2 failed)"
DESTROY_FAILS="m2"
expect_failure
assert_calls "machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"
assert_contains "$CALLS_LOG.summary" "o destroy da Machine m2 falhou e a app ficou com uma Machine a mais, o clone vigia-m2"
assert_state "m1 m2 clone1"
expect_failure
assert_calls "machine destroy m2 -a app-teste --force"
assert_contains "$CALLS_LOG.summary" "já tem o clone vigia-m2"
assert_state "m1 m2 clone1"
DESTROY_FAILS=""
expect_failure
assert_calls "machine destroy m2 -a app-teste --force"
assert_state "m1 clone1"
assert_probe_after_repair
expect_success
assert_calls ""

# A forma de 2026-08-10 com o destroy recusado: m2 suspensa recusa o start por
# capacidade, com a sonda vermelha. Na passada seguinte, sem sonda, m2 não tem
# mais como parecer presa (segue só suspensa), e na horária o clone deixou a
# sonda verde: é o clone com o nome do vigia que a denuncia, nos dois modos.
set_state "$(machine m2 suspended)"
PROBE_OK=0
START_FAILS="m2"
DESTROY_FAILS="m2"
expect_failure probe
assert_calls "machine start m2 -a app-teste
machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"
assert_state "m2 clone1"
PROBE_OK=1
START_FAILS=""
expect_failure
assert_calls "machine destroy m2 -a app-teste --force"
assert_state "m2 clone1"
DESTROY_FAILS=""
expect_failure probe
assert_calls "machine destroy m2 -a app-teste --force"
assert_state "clone1"
expect_success probe
assert_calls ""

# Duas presas e o destroy da primeira recusado: a segunda é consertada na
# mesma passada, em vez de esperar a primeira destravar.
set_state "$(machine m1 failed)" "$(machine m2 failed)"
DESTROY_FAILS="m1"
expect_failure
assert_calls "machine clone m1 -a app-teste --region gru --name vigia-m1
machine destroy m1 -a app-teste --force
machine clone m2 -a app-teste --region gru --name vigia-m2
machine destroy m2 -a app-teste --force"
assert_state "m1 clone1 clone2"
DESTROY_FAILS=""

# O clone de m2 cai enquanto o vigia clona m1, na mesma passada: o estado dele
# é relido na vez de m2, e a original, que voltou a servir, fica.
set_state "$(machine m1 failed)" "$(machine m2)" '{"id":"c2","name":"vigia-m2","state":"started","region":"gru","events":[]}'
CLONE_BREAKS="vigia-m2"
expect_failure
assert_calls "machine clone m1 -a app-teste --region gru --name vigia-m1
machine destroy m1 -a app-teste --force"
assert_contains "$CALLS_LOG.summary" 'o clone vigia-m2 da Machine m2 está "failed"'
assert_state "m2 c2 clone1"
unset CLONE_BREAKS

# Clone do vigia que não está de pé (o `machine clone` criou a Machine e
# falhou antes de iniciá-la): destruir a original seria ficar só com uma
# Machine que não serve. Nada é destruído nem clonado; o vigia avisa e falha.
unset MACHINES_STATE
MACHINES_JSON="$(machines "$(machine m2 failed)" '{"id":"c1","name":"vigia-m2","state":"stopped","region":"gru","events":[]}')"
expect_failure
assert_calls ""
assert_contains "$CALLS_LOG.summary" 'o clone vigia-m2 da Machine m2 está "stopped"'

# O clone de um conserto pela metade trava também, com a original ainda na
# app: consertá-lo à parte (clonar o clone e destruí-lo) apagaria o nome que o
# liga à original, e a Machine a mais ficaria sem aviso. O vigia não mexe em
# nenhuma das duas e segue falhando, passada após passada, com a original
# presa ou de volta ao ar.
for original_state in failed started; do
  MACHINES_JSON="$(machines "$(machine m2 "$original_state")" '{"id":"c1","name":"vigia-m2","state":"failed","region":"gru","events":[]}')"
  expect_failure
  assert_calls ""
  assert_contains "$CALLS_LOG.summary" 'o clone vigia-m2 da Machine m2 está "failed"'
  assert_no_probe
done

# Depois do conserto completo o clone é a Machine normal da app e segue com o
# nome do vigia: se travar, é consertado como qualquer outra.
MACHINES_JSON="$(machines '{"id":"c1","name":"vigia-m2","state":"failed","region":"gru","events":[]}')"
expect_failure
assert_calls "machine clone c1 -a app-teste --region gru --name vigia-c1
machine destroy c1 -a app-teste --force"

# A releitura da lista falha ou não traz mais a Machine presa: nada é clonado
# nem destruído às cegas.
# A lista que não é array interrompe o conserto ali, sem a sonda final.
MACHINES_JSON="$(machines "$(machine m2 failed)")"
for MACHINES_AFTER_PROBE_JSON in "Error: 502 from API" '{"a":{"id":"m2"}}'; do
  expect_failure
  assert_calls ""
  assert_contains "$CALLS_LOG.summary" "conserto interrompido"
  assert_no_probe
  if grep -Fq "nenhuma Machine clonada" "$CALLS_LOG.summary"; then
    echo "a releitura que falha tem de interromper o conserto, e não seguir adiante" >&2
    exit 1
  fi
done
MACHINES_AFTER_PROBE_JSON="[]"
expect_failure
assert_calls ""
assert_contains "$CALLS_LOG.summary" "não está mais na app"
assert_contains "$CALLS_LOG.summary" "nenhuma Machine clonada ou destruída"
assert_no_probe
unset MACHINES_AFTER_PROBE_JSON

# O clone estava de pé na primeira listagem e cai durante a sonda: o que vale
# é a lista lida na hora do conserto, e a original, a única que ainda pode
# servir, não é destruída.
MACHINES_JSON="$(machines "$(machine m2)" '{"id":"c1","name":"vigia-m2","state":"started","region":"gru","events":[]}')"
MACHINES_AFTER_PROBE_JSON="$(machines "$(machine m2)" '{"id":"c1","name":"vigia-m2","state":"failed","region":"gru","events":[]}')"
PROBE_OK=0
START_FAILS_OTHER="c1"
START_OTHER_MESSAGE="failed to start: 503 Service Unavailable"
expect_failure probe
assert_calls "machine start c1 -a app-teste"
assert_contains "$CALLS_LOG.summary" 'o clone vigia-m2 da Machine m2 está "failed"'
unset MACHINES_AFTER_PROBE_JSON START_OTHER_MESSAGE
START_FAILS_OTHER=""
PROBE_OK=1

# Resposta fora do formato: recusa sem agir.
MACHINES_JSON='{"unexpected":"shape"}'
expect_failure
assert_calls ""

# Argumentos inválidos.
MACHINES_JSON='[]'
expect_failure sonda
if env "PATH=$tmp_dir/bin:$PATH" bash "$vigia" >/dev/null 2>&1; then
  echo "vigia sem argumentos deveria recusar" >&2
  exit 1
fi

# O workflow: sonda só no agendamento horário, e cada app na mesma fila de
# concorrência do seu deploy, para o vigia nunca ler as Machines transitórias
# de um bluegreen em curso e "consertar" uma delas.
ruby -ryaml -e '
  workflow = YAML.safe_load(File.read(ARGV.fetch(0)), aliases: true)
  trigger = workflow["on"] || workflow[true]
  crons = trigger.fetch("schedule").map { |entry| entry.fetch("cron") }
  abort("vigia precisa de dois agendamentos: com e sem sonda") unless crons.length == 2
  # As passadas sem sonda são as frequentes, de vários minutos por hora; a
  # horária, com sonda, tem um minuto só. A expressão inteira é comparada, e não
  # só a presença do cron, para que trocar `!=` por `==` (sonda em toda passada
  # frequente e nunca na horária) reprove.
  no_probe_cron = crons.find { |c| c.split.first.include?(",") }
  abort("sem o agendamento frequente, sem sonda") unless no_probe_cron
  # \x27 é a aspa simples, que não cabe literal dentro do script entre aspas
  # simples do bash.
  q = "\x27"
  expected_mode = "${{ inputs.force_probe && #{q}force-probe#{q} || (github.event.schedule != #{q}#{no_probe_cron}#{q} && #{q}probe#{q} || #{q}#{q}) }}"
  dispatch_input = trigger.fetch("workflow_dispatch").fetch("inputs").fetch("force_probe")
  abort("force_probe precisa ter default false") unless dispatch_input.fetch("default") == false
  jobs = workflow.fetch("jobs")
  # A URL é comparada inteira, na posição do argumento: a sonda tem de ir ao
  # hostname .fly.dev de cada app, e não ao domínio próprio nem à outra app.
  {
    "frontend" => ["fly-deploy-frontend", "gui-analise-sistematica-frontend", "https://gui-analise-sistematica-frontend.fly.dev/api/health", "FLY_API_TOKEN_FRONTEND"],
    "api" => ["fly-deploy-backend", "gui-analise-sistematica-api", "https://gui-analise-sistematica-api.fly.dev/health", "FLY_API_TOKEN }}"],
  }.each do |name, (group, app, url, token)|
    job = jobs.fetch(name)
    abort("#{name}: fora da fila do deploy") unless job.fetch("concurrency").fetch("group") == group
    step = job.fetch("steps").find { |s| s["run"]&.include?("fly-vigia.sh") }
    abort("#{name}: sem passo do vigia") unless step
    args = step["run"].split
    abort("#{name}: app errada: #{args[2]}") unless args[2] == app
    abort("#{name}: URL de health errada: #{args[3]}") unless args[3] == url
    abort("#{name}: token errado") unless step.fetch("env").fetch("FLY_API_TOKEN").include?(token)
    probe = step.fetch("env").fetch("VIGIA_MODO")
    abort("#{name}: a sonda tem de depender do agendamento: #{probe}") unless probe == expected_mode
  end
' "$workflow"

echo "Vigia das Machines validado."
