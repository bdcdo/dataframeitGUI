"""CLI local de LLM do dataframeitGUI.

O LLM roda na máquina de quem o executa, com a service key do Supabase, e não
mais numa API publicada. O app guarda prompt e configuração do modelo (aba LLM >
Configurar) e lê o que a execução publica: respostas, `llm_runs` e a fila de
auto-revisão. Uso, a partir de `backend/`:

    uv run --env-file .env python -m cli run --project <id> [--filter-mode pending]
    uv run --env-file .env python -m cli prompt --project <id>
    uv run --env-file .env python -m cli reconcile

`--env-file` põe no ambiente também as chaves dos provedores, que o LangChain
lê de lá (ver `.env.example`).
"""

from __future__ import annotations

import argparse
import logging
import sys
import threading
import traceback
import uuid
from collections.abc import Sequence
from typing import Any, cast

from services import llm_runner
from services.auto_review_reconciliation import wake_auto_review_reconciliation
from services.supabase_client import get_supabase

FILTER_MODES = ("all", "pending", "max_responses", "random_sample")
_PROGRESS_INTERVAL_SECONDS = 5.0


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
    run.add_argument("--filter-mode", choices=FILTER_MODES, default="all")
    run.add_argument(
        "--max-response-count",
        type=_non_negative,
        help="com max_responses: docs com até N respostas LLM",
    )
    run.add_argument(
        "--sample-size", type=_positive, help="com random_sample: N documentos"
    )

    prompt = commands.add_parser(
        "prompt", help="mostra o prompt final que a execução usa"
    )
    prompt.add_argument("--project", required=True, type=_uuid)

    commands.add_parser(
        "reconcile", help="pede ao app que drene a fila de auto-revisão"
    )
    return parser


def _validate_run_args(parser: argparse.ArgumentParser, args) -> None:
    if args.filter_mode == "random_sample" and args.sample_size is None:
        parser.error("--filter-mode random_sample exige --sample-size")
    if args.filter_mode == "max_responses" and args.max_response_count is None:
        parser.error("--filter-mode max_responses exige --max-response-count")
    if args.documents is not None:
        # Mantém a ordem e tira repetidos: o runner lê cada id uma vez.
        args.documents = list(dict.fromkeys(args.documents))


def _report_progress(job_id: str, stop: threading.Event) -> None:
    last = None
    while not stop.wait(_PROGRESS_INTERVAL_SECONDS):
        state = llm_runner._jobs.get(job_id) or {}
        current = (state.get("phase"), state.get("progress"), state.get("total"))
        if current != last:
            print(
                f"[{current[0]}] {current[1] or 0}/{current[2] or 0} documentos",
                file=sys.stderr,
            )
            last = current


def _close_interrupted_run(job_id: str, error: BaseException) -> None:
    """Fecha a run como erro quando o CLI é interrompido (Ctrl+C).

    `run_llm` só captura `Exception`; sem isto a linha de `llm_runs` ficaria
    "running" até o corte de heartbeat da próxima execução.
    """
    counters = llm_runner._jobs.get(job_id) or {}
    llm_runner._persist_run_error(
        get_supabase(),
        job_id,
        RuntimeError("Execução interrompida no CLI."),
        "".join(traceback.format_exception(error)),
        counters=counters,
    )


def run(args) -> int:
    sb = get_supabase()
    cleaned = llm_runner.mark_stale_runs_as_error(sb, args.project)
    if cleaned:
        print(f"{cleaned} execução(ões) abandonada(s) marcada(s) como erro.")

    job_id = str(uuid.uuid4())
    llm_runner.init_job(job_id, args.project, args.filter_mode)
    print(f"Execução {job_id} iniciada.")

    stop = threading.Event()
    reporter = threading.Thread(
        target=_report_progress, args=(job_id, stop), daemon=True
    )
    reporter.start()
    try:
        llm_runner.run_llm(
            job_id,
            args.project,
            args.documents,
            args.filter_mode,
            args.max_response_count,
            args.sample_size,
        )
    except KeyboardInterrupt as error:
        _close_interrupted_run(job_id, error)
        print("Interrompida; a run foi marcada como erro.", file=sys.stderr)
        return 130
    finally:
        stop.set()
        reporter.join()

    state = llm_runner._jobs[job_id]
    print(
        f"{state['status']}: {state['progress']}/{state['total']} documentos "
        f"({state['processed_complete']} completos, "
        f"{state['processed_partial']} parciais, "
        f"{state['processed_empty']} vazios)."
    )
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


def reconcile(_args) -> int:
    return 0 if wake_auto_review_reconciliation() else 1


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    # Uma linha por requisição ao PostgREST encobriria o progresso da run.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "run":
        _validate_run_args(parser, args)
        return run(args)
    if args.command == "prompt":
        return prompt(args)
    return reconcile(args)


if __name__ == "__main__":
    sys.exit(main())
