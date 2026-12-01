#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fly_config="$repo_root/frontend/fly.toml"
mode="${1:-}"

# Cardinalidade contratada. Duas Machines eliminam o ponto único de falha por
# host (#664): com uma só, perder o host derruba a produção e ela não se
# recupera sozinha — em 2026-08-10 o host de gru ficou sem CPU livre e foi
# preciso `machine clone` manual para outro host.
readonly expected_machines=2
# Região contratada, declarada aqui uma vez porque os dois modos dependem dela:
# o postflight exige que as Machines estejam nela, e o preflight precisa recusar
# o que estiver fora (ver a verificação logo abaixo).
readonly expected_region="gru"

if [[ "$mode" != "pre" && "$mode" != "post" ]]; then
  echo "uso: $0 pre|post" >&2
  exit 64
fi

machines_json="$(flyctl machine list -c "$fly_config" --json)"
if ! machine_count="$(jq -er '
  if type == "array" then length
  else error("resposta de Machines não é um array")
  end
' <<<"$machines_json")"; then
  echo "Não foi possível interpretar a lista de Machines do frontend." >&2
  exit 1
fi

# Vale para os DOIS modos. No preflight não é redundante com a contagem: o
# `flyctl machine list` enxerga todas as regiões, mas o `flyctl scale count` do
# workflow é escopado em `--region $expected_region`. Uma Machine em gru mais
# uma fora passaria pela contagem (2 <= 2) e a escala levaria gru de 1 para 2,
# totalizando 3 — divergência criada DEPOIS do gate que existe para recusá-la, e
# que travaria todo deploy seguinte no preflight. Recusar aqui custa exigir que
# um `machine clone` de incidente fora de gru seja resolvido antes do deploy.
if ! jq -e --arg region "$expected_region" 'all(.[]; .region == $region)' >/dev/null <<<"$machines_json"; then
  echo "Deploy recusado: há Machine do frontend fora de $expected_region; a escala do workflow é escopada nessa região e não convergiria a cardinalidade total." >&2
  exit 1
fi

if [[ "$mode" == "pre" ]]; then
  if ((machine_count > expected_machines)); then
    echo "Deploy recusado: o frontend tem $machine_count Machines; o contrato é $expected_machines. Reduza explicitamente antes do deploy." >&2
    exit 1
  fi
  # Menos de $expected_machines é tolerado aqui de propósito: o `flyctl scale
  # count` do workflow roda DEPOIS deste gate e é quem converge de volta para
  # duas. Exigir a cardinalidade cheia já no preflight impediria o deploy de se
  # auto-curar depois de perder uma Machine.
  echo "Preflight Fly aprovado: $machine_count Machine(s)."
  exit 0
fi

if ((machine_count != expected_machines)); then
  echo "Deploy inválido: esperado exatamente $expected_machines Machines do frontend, encontrado $machine_count." >&2
  exit 1
fi

# Sob demanda, uma Machine pode estar parada logo depois do deploy. O postflight
# a liga, para provar que cada uma das duas sobe no host em que está e passa no
# health (#644: a parada que não voltava era justamente a que ninguém tinha
# ligado). O proxy volta a pará-las quando ficarem ociosas.
stopped_ids="$(jq -r '.[] | select(.state == "stopped") | .id' <<<"$machines_json")"
if [[ -n "$stopped_ids" ]]; then
  while read -r machine_id; do
    echo "Ligando a Machine parada $machine_id para conferir o health."
    flyctl machine start "$machine_id" -c "$fly_config"
  done <<<"$stopped_ids"
  machines_json="$(flyctl machine list -c "$fly_config" --json)"
fi

# `all` quantifica sobre TODAS as Machines em vez de inspecionar .[0]: com mais
# de uma, validar só a primeira aprovaria um deploy em que a segunda subiu
# parada ou com outro tamanho. A região não entra aqui — já foi verificada
# acima, para os dois modos, e repeti-la abriria espaço para as duas definições
# divergirem.
if ! jq -e '
  all(.[];
    .state == "started"
    and .config.guest.cpu_kind == "shared"
    and .config.guest.cpus == 1
    and .config.guest.memory_mb == 1024)
' >/dev/null <<<"$machines_json"; then
  echo "Deploy inválido: todas as Machines devem estar iniciadas com shared-cpu-1x e 1 GB." >&2
  exit 1
fi

# O autostop é conferido na config APLICADA, e não só no fly.toml: um `machine
# clone` ou `machine update` fora do fluxo de deploy pode deixar outra forma na
# Machine, e o contrato do fly.toml só prova a intenção declarada. Tem de ser
# "stop" com autostart ligado: "suspend" voltou com o relógio parado em
# 2026-11-03 (#837), e sem autostart a Machine parada não volta.
#
# Quantifica sobre TODAS as Machines: a segunda tende a nascer de um `scale
# count`/`clone`, fora do fluxo que corrige a config. O flyctl serializa o
# "stop" como "stop" ou como o booleano true (legado); "off" sai como false.
if ! jq -e '
  all(.[];
    (.config.services | type) == "array"
    and (.config.services | length) > 0
    and all(.config.services[]; (.autostop == "stop" or .autostop == true) and .autostart == true))
' >/dev/null <<<"$machines_json"; then
  echo "Deploy inválido: todas as Machines precisam estar com autostop \"stop\" e autostart ligado." >&2
  exit 1
fi

machine_ids_json="$(jq -r '[.[].id | select(type == "string" and length > 0)]' <<<"$machines_json")"
if ! jq -e --argjson expected "$expected_machines" 'length == $expected' >/dev/null <<<"$machine_ids_json"; then
  echo "Deploy inválido: não foi possível ler o id de todas as $expected_machines Machines." >&2
  exit 1
fi
readonly health_attempts=12
readonly health_interval_seconds=10

# Sob demanda, o proxy pode parar uma Machine ociosa no meio desta espera. O que
# o postflight prova é que cada Machine sobe e fica saudável ao menos uma vez:
# a que já passou continua aprovada se parar depois (é o "stop" funcionando), e
# a que parou antes de passar é ligada de novo e esperada.
passed_ids='[]'
for ((attempt = 1; attempt <= health_attempts; attempt += 1)); do
  if ((attempt > 1)) && current_json="$(flyctl machine list -c "$fly_config" --json)"; then
    while read -r machine_id; do
      [[ -n "$machine_id" ]] || continue
      echo "A Machine $machine_id parou antes de passar no health; ligando de novo."
      flyctl machine start "$machine_id" -c "$fly_config" || true
    done < <(jq -r --argjson passed "$passed_ids" '.[] | select(.state == "stopped" and (.id as $id | $passed | any(.[]; . == $id) | not)) | .id' <<<"$current_json")
  fi

  # Acumula as Machines com todos os checks em "passing" nesta leitura. Uma
  # Machine verde e outra vermelha não aprova: cada id precisa ter passado.
  if checks_json="$(flyctl checks list -c "$fly_config" --json)" && passed_now="$(jq -ce --argjson ids "$machine_ids_json" '
    . as $by_machine
    | select(type == "object")
    | [$ids[]
      | . as $id
      | ($by_machine[$id] // null) as $checks
      | select(($checks | type) == "array"
        and ($checks | length) > 0
        and all($checks[]; .status == "passing"))]
  ' <<<"$checks_json")"; then
    passed_ids="$(jq -cn --argjson a "$passed_ids" --argjson b "$passed_now" '$a + $b | unique')"
  fi

  if jq -e --argjson ids "$machine_ids_json" '. as $passed | all($ids[]; . as $id | $passed | any(.[]; . == $id))' >/dev/null <<<"$passed_ids"; then
    echo "Postflight Fly aprovado: $expected_machines Machines em $expected_region, shared-cpu-1x/1 GB, saudáveis."
    exit 0
  fi

  if ((attempt < health_attempts)); then
    echo "Health ainda não passou (tentativa $attempt/$health_attempts); nova verificação em ${health_interval_seconds}s."
    sleep "$health_interval_seconds"
  fi
done

echo "Deploy inválido: as $expected_machines Machines não apresentaram health check verde após $health_attempts tentativa(s)." >&2
exit 1
