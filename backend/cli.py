"""CLI local de LLM do dataframeitGUI.

O LLM roda na máquina de quem o executa, com a service key do Supabase, e não
mais numa API publicada. O app guarda prompt e configuração do modelo (aba LLM >
Configurar) e lê o que a execução publica: respostas e `llm_runs`. Uso, a
partir de `backend/`:

    uv run --env-file .env python -m cli run --project <id> [--filter-mode pending]
    uv run --env-file .env python -m cli prompt --project <id>

`--env-file` põe no ambiente também as chaves dos provedores, que o LangChain
lê de lá (ver `.env.example`).
"""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import threading
import traceback
import uuid
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any, cast

from services import llm_runner
from services.supabase_client import get_supabase

FILTER_MODES = ("all", "pending", "max_responses", "random_sample")
_PROGRESS_INTERVAL_SECONDS = 5.0
# A cada quanto a thread de progresso renova o heartbeat da run.
_HEARTBEAT_INTERVAL_SECONDS = 60.0


def _uuid(value: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError as error:
        raise argparse.ArgumentTypeError(f"UUID inválido: {value}") from error


def _non_negative(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("precisa ser >= 0")
    return number


def _positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("precisa ser >= 1")
    return number


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m cli", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    run = commands.add_parser("run", help="roda o LLM nos documentos do projeto")
    run.add_argument("--project", required=True, type=_uuid)
    run.add_argument(
        "--documents",
        nargs="+",
        type=_uuid,
        metavar="ID",
        help="restringe a estes documentos (o --filter-mode vale dentro deles)",
    )
    run.add_argument(
        "--filter-mode",
        choices=FILTER_MODES,
        help="padrão: all, com confirmação se já houver resposta do LLM; "
        "escolher o modo aqui dispensa a pergunta (use em scripts)",
    )
    run.add_argument(
        "--max-response-count",
        type=_non_negative,
        help="com max_responses: docs com até N respostas LLM",
    )
    run.add_argument(
        "--sample-size", type=_positive, help="com random_sample: N documentos"
    )
    run.add_argument(
        "--force",
        action="store_true",
        help="roda mesmo com outra execução viva no projeto",
    )

    prompt = commands.add_parser(
        "prompt", help="mostra o prompt final que a execução usa"
    )
    prompt.add_argument("--project", required=True, type=_uuid)
    return parser


def _validate_run_args(parser: argparse.ArgumentParser, args) -> None:
    if args.filter_mode == "random_sample" and args.sample_size is None:
        parser.error("--filter-mode random_sample exige --sample-size")
    if args.filter_mode == "max_responses" and args.max_response_count is None:
        parser.error("--filter-mode max_responses exige --max-response-count")
    # Sem o modo, estas opções seriam ignoradas e a run cobriria tudo.
    if args.filter_mode is None and args.sample_size is not None:
        parser.error("--sample-size exige --filter-mode random_sample")
    if args.filter_mode is None and args.max_response_count is not None:
        parser.error("--max-response-count exige --filter-mode max_responses")
    if args.documents is not None:
        # Mantém a ordem e tira repetidos: o runner lê cada id uma vez.
        args.documents = list(dict.fromkeys(args.documents))


def _confirm_redo(sb, args) -> bool:
    """Se a run sem modo escolhido pode refazer o que o LLM já respondeu.

    Só pergunta quando `--filter-mode` não veio: quem escreveu o modo já disse o
    que quer rodar, e é assim que um script declara a intenção, sem uma segunda
    opção para dispensar a pergunta.
    """
    answered, total = llm_runner.count_answered_documents(
        sb, args.project, args.documents
    )
    if not answered:
        return True
    print(
        f"{answered} de {total} documento(s) já têm resposta do LLM e serão "
        "refeitos: cada um paga o provedor de novo, e a resposta nova toma o "
        "lugar da atual na Comparação.",
        file=sys.stderr,
    )
    if not sys.stdin.isatty():
        print(
            "Sem terminal para confirmar, nada foi executado. Escolha o modo: "
            "--filter-mode all refaz todos; --filter-mode pending roda só os "
            "que faltam.",
            file=sys.stderr,
        )
        return False
    print("Refazer? [s/N] ", end="", file=sys.stderr, flush=True)
    try:
        confirmed = input().strip().lower() in ("s", "sim")
    except (EOFError, KeyboardInterrupt):
        confirmed = False
    if not confirmed:
        print(
            "Nada foi executado. Para rodar só os que faltam: --filter-mode pending.",
            file=sys.stderr,
        )
    return confirmed


def _report_progress(job_id: str, stop: threading.Event) -> None:
    """Mostra o progresso e, a cada minuto, renova o heartbeat.

    O heartbeat do runner só anda quando um documento volta do provider; um
    canário lento passaria de 10 minutos sem ele, e a run viva sairia do badge
    ou seria marcada como abandonada por outra execução. Aqui "viva" passa a
    ser "o processo do CLI está de pé".
    """
    last = None
    elapsed = 0.0
    while not stop.wait(_PROGRESS_INTERVAL_SECONDS):
        state = llm_runner._jobs.get(job_id) or {}
        current = (state.get("phase"), state.get("progress"), state.get("total"))
        if current != last:
            print(
                f"[{current[0]}] {current[1] or 0}/{current[2] or 0} documentos",
                file=sys.stderr,
            )
            last = current
        elapsed += _PROGRESS_INTERVAL_SECONDS
        if elapsed >= _HEARTBEAT_INTERVAL_SECONDS:
            elapsed = 0.0
            _touch_heartbeat(job_id)


def _touch_heartbeat(job_id: str) -> None:
    try:
        get_supabase().table("llm_runs").update(
            {"heartbeat_at": datetime.now(timezone.utc).isoformat()}
        ).eq("job_id", job_id).eq("status", "running").execute()
    except Exception:
        logging.getLogger(__name__).warning(
            "Failed to renew heartbeat of run %s", job_id, exc_info=True
        )


def _stop_reporter(stop: threading.Event, reporter: threading.Thread) -> None:
    stop.set()
    if reporter.is_alive():
        # Com teto: a thread é daemon, e uma renovação lenta do heartbeat não
        # pode segurar a saída do CLI.
        reporter.join(timeout=_PROGRESS_INTERVAL_SECONDS)


def _running_run_count(sb, project_id: str) -> int:
    """Runs do projeto ainda "running" depois da limpeza das abandonadas.

    Chamado logo depois de `mark_stale_runs_as_error`: o que sobra tem
    heartbeat recente, ou seja, outra execução viva neste ou noutro terminal.
    """
    result = (
        sb.table("llm_runs")
        .select("id", count="exact", head=True)
        .eq("project_id", project_id)
        .eq("status", "running")
        .execute()
    )
    return result.count or 0


def _close_interrupted_run(job_id: str, error: BaseException) -> None:
    """Fecha a run como erro quando o CLI é interrompido (Ctrl+C, SIGTERM, SIGHUP).

    `run_llm` só captura `Exception`; sem isto a linha de `llm_runs` ficaria
    "running" até o corte de heartbeat da próxima execução. O UPDATE só pega
    run ainda "running" no banco: a interrupção que chega depois da conclusão,
    ou do erro já gravado pelo runner, não os sobrescreve.
    """
    llm_runner._persist_run_error(
        get_supabase(),
        job_id,
        RuntimeError("Execução interrompida no CLI."),
        "".join(traceback.format_exception(error)),
        counters=llm_runner._jobs.get(job_id),
        only_if_running=True,
    )


def run(args) -> int:
    sb = get_supabase()
    # Antes da checagem de execução viva: a pergunta pode ficar minutos à espera,
    # e outra execução começaria nesse intervalo.
    if args.filter_mode is None and not _confirm_redo(sb, args):
        return 1
    cleaned = llm_runner.mark_stale_runs_as_error(sb, args.project)
    if cleaned:
        print(f"{cleaned} execução(ões) abandonada(s) marcada(s) como erro.")
    # Duas execuções no mesmo projeto pagariam o provider duas vezes pelos
    # mesmos documentos e publicariam duas respostas para cada um.
    alive = _running_run_count(sb, args.project)
    if alive and not args.force:
        print(
            f"Há {alive} execução(ões) viva(s) neste projeto (aba Execuções). "
            "Espere terminar ou use --force. Uma execução cujo processo morreu "
            "sem fechar sai daqui depois de 10 minutos sem heartbeat.",
            file=sys.stderr,
        )
        return 1
    filter_mode = args.filter_mode or "all"

    job_id = str(uuid.uuid4())
    stop = threading.Event()
    reporter = threading.Thread(
        target=_report_progress, args=(job_id, stop), daemon=True
    )
    try:
        llm_runner.init_job(job_id, args.project, filter_mode)
        print(f"Execução {job_id} iniciada.")
        reporter.start()
        llm_runner.run_llm(
            job_id,
            args.project,
            args.documents,
            filter_mode,
            args.max_response_count,
            args.sample_size,
        )
    except KeyboardInterrupt as error:
        _stop_reporter(stop, reporter)
        _close_interrupted_run(job_id, error)
        # Depois de fechar a run: com o terminal fechado (SIGHUP), o `print`
        # pode falhar.
        print("Interrompida; a run foi marcada como erro.", file=sys.stderr)
        return 130
    finally:
        _stop_reporter(stop, reporter)

    state = llm_runner._jobs[job_id]
    print(
        f"{state['status']}: {state['progress']}/{state['total']} documentos "
        f"({state['processed_complete']} completos, "
        f"{state['processed_partial']} parciais, "
        f"{state['processed_empty']} vazios)."
    )
    for notice in (
        llm_runner.coverage_notice(state),
        llm_runner.without_text_notice(state["skipped_without_text"]),
    ):
        if notice:
            print(notice)
    if state["status"] != "completed":
        for message in state["errors"]:
            print(message, file=sys.stderr)
        return 1
    return 0


def prompt(args) -> int:
    project = cast(
        dict[str, Any],
        get_supabase()
        .table("projects")
        .select("description, prompt_template")
        .eq("id", args.project)
        .single()
        .execute()
        .data,
    )
    print(
        llm_runner._build_prompt(project.get("description"), project["prompt_template"])
    )
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    # Uma linha por requisição, ao PostgREST (httpx) ou ao Gemini (httpx2),
    # encobriria o progresso da run.
    for name in ("httpx", "httpx2"):
        logging.getLogger(name).setLevel(logging.WARNING)
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "run":
        _validate_run_args(parser, args)
        # Terminal fechado e `kill` viram a mesma interrupção do Ctrl+C, que
        # fecha a run em `llm_runs` em vez de deixá-la "running".
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        if hasattr(signal, "SIGHUP"):  # ausente no Windows
            signal.signal(signal.SIGHUP, signal.default_int_handler)
        return run(args)
    return prompt(args)


if __name__ == "__main__":
    sys.exit(main())
