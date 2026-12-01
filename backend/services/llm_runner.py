"""
LLM runner service — coordinates dataframeit execution.

Security: o schema Pydantic do projeto é reconstruído a partir do AST validado
(`build_model_from_code`), sem exec — ver services/pydantic_compiler.
"""

from __future__ import annotations

import hashlib
import logging
import math
import random
import re
import sys
import threading
import time
import traceback
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from copy import copy
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import TYPE_CHECKING, Any, Optional, Union, get_args, get_origin

from supabase import PostgrestAPIError

from services.auto_review_reconciliation import wake_auto_review_reconciliation_sync
from services.condition_evaluator import (
    evaluate_condition,
    extract_field_conditions,
    hidden_conditionals,
)
from services.pydantic_compiler import (
    build_model_from_code,
    extract_json_schema_extra,
    field_target,
    unwrap_optional,
)
from services.supabase_client import get_supabase

if TYPE_CHECKING:
    import pandas as pd

# Cópia de `dataframeit.errors.RECOVERABLE_ERRORS` mantida aqui por dois
# motivos: (1) importar `dataframeit.errors` executa `dataframeit/__init__.py`,
# que puxa `dataframeit.core`, `langchain_core` e `langsmith` no boot do
# uvicorn (~0,6–1,5 s desperdiçados em todo cold start); (2) os testes
# substituem `sys.modules["dataframeit"]` por um SimpleNamespace sem
# submódulos. O teste de paridade em `tests/test_boot_imports.py` acusa
# qualquer divergência quando `dataframeit` for atualizado (mesmo padrão de
# `_DATAFRAMEIT_EXTRA_KEYS` abaixo).
RECOVERABLE_ERRORS = (
    # Timeouts e deadlines
    "DeadlineExceeded",
    "Timeout",
    "TimeoutError",
    "ReadTimeout",
    "ConnectTimeout",
    # Rate limits
    "RateLimitError",
    "ResourceExhausted",
    "TooManyRequests",
    "429",
    # Erros de servidor temporários
    "ServiceUnavailable",
    "InternalServerError",
    "500",
    "502",
    "503",
    "504",
    # Erros de conexão
    "ConnectionError",
    "ConnectionReset",
    "SSLError",
    # Tavily - rate limit/quota
    "UsageLimitExceededError",
)

logger = logging.getLogger(__name__)

# In-memory job tracking
_jobs: dict[str, dict] = {}

# Job "running" sem heartbeat há mais que isto não conta como ativo. É o corte
# de 10 min de mark_stale_runs_as_error, com folga: uma thread travada, ou um
# except que falhou ao gravar o erro, deixaria o status preso em "running", e o
# keepalive (services/job_keepalive.py) nunca mais deixaria a Machine pausar.
_ACTIVE_JOB_STALE_SECONDS = 15 * 60


def active_job_count() -> int:
    """Quantos jobs deste processo estão em curso, com heartbeat recente."""
    now = time.time()
    # `list()` copia os valores antes de iterar: as runs rodam em threads do
    # threadpool e `init_job` acrescenta chaves a `_jobs` enquanto isto roda no
    # event loop (mesmo motivo da cópia em `get_job_status`).
    return sum(
        1
        for job in list(_jobs.values())
        if job.get("status") == "running"
        and now - max(job.get("started_at", 0.0), job.get("last_progress_persist", 0.0))
        < _ACTIVE_JOB_STALE_SECONDS
    )


_JUSTIFICATION_FIELD_SUFFIX = "_justification"
_GENERATED_JUSTIFICATION_FIELDS_ATTR = "__generated_justification_fields__"

# SQLSTATE reservado por publish_latest_llm_response e por
# enforce_current_response_round_write para "a rodada corrente mudou".
# Migrations 20260820170000_round_write_allows_maintenance.sql e
# 20260827160000_llm_publish_demotes_across_rounds.sql; espelho no frontend em
# src/actions/responses.ts. Deliberadamente não é 40001: aquele código promete
# que repetir pode dar certo, e aqui a condição nunca converge sozinha.
_ROUND_CHANGED_SQLSTATE = "P0R01"

# Falha de publicação quase nunca é de uma linha só: RLS negada, pool esgotado
# e gateway fora falham nas N. O corte tolera a falha isolada sem pagar N
# round-trips condenados quando a causa é da run inteira, que produziriam N
# cópias da mesma mensagem no lugar de um diagnóstico.
_MAX_CONSECUTIVE_PUBLISH_FAILURES = 5


def _status_from_row(row: dict) -> dict:
    """Shape a llm_runs row as a StatusResponse-compatible dict."""
    status = row.get("status", "error")
    return {
        "status": status,
        # `llm_runs.phase` é anulável e `StatusResponse.phase` é `str`: fase
        # nula derrubava a rota de status com 500. Os status terminais são
        # também fases válidas; run viva sem fase está na fase do INSERT.
        "phase": row.get("phase") or ("loading" if status == "running" else status),
        "progress": row.get("progress") or 0,
        "total": row.get("total") or 0,
        "errors": [row["error_message"]] if row.get("error_message") else [],
        "eta_seconds": None,
        "error_traceback": row.get("error_traceback"),
        "error_type": row.get("error_type"),
        "error_line": row.get("error_line"),
        "error_column": row.get("error_column"),
        "pydantic_code": row.get("pydantic_code"),
        # Counters persistidos em llm_runs pelo save loop (ver
        # _persist_run_progress). No fallback de container reiniciado, ainda
        # mostram o ultimo snapshot conhecido — antes desta migration ficavam
        # zerados, o que mascarava o trabalho ja feito.
        "processed_complete": row.get("processed_complete") or 0,
        "processed_partial": row.get("processed_partial") or 0,
        "processed_empty": row.get("processed_empty") or 0,
    }


def get_job_status(job_id: str) -> dict:
    if job_id in _jobs:
        # Cópia, e não o dict vivo: a run roda numa thread do threadpool e
        # acrescenta chaves ao estado (`warnings`, por setdefault) enquanto a
        # rota de status serializa a resposta no event loop. Iterar um dict
        # que outra thread aumenta levanta "dictionary changed size during
        # iteration"; `dict()` copia sem executar código Python, sob o GIL.
        return dict(_jobs[job_id])
    # Fallback: job vanished from memory (container restart) but may exist in DB.
    try:
        sb = get_supabase()
        row = (
            sb.table("llm_runs")
            .select(
                "status, phase, progress, total, error_message, error_type, "
                "error_traceback, error_line, error_column, pydantic_code, "
                "processed_complete, processed_partial, processed_empty"
            )
            .eq("job_id", job_id)
            .maybe_single()
            .execute()
            .data
        )
        if row:
            return _status_from_row(row)
    except Exception:
        logger.exception("Failed to fetch job status from llm_runs fallback")
    return {
        "status": "error",
        "phase": "error",
        "progress": 0,
        "total": 0,
        "errors": ["Job not found"],
        "eta_seconds": None,
        "processed_complete": 0,
        "processed_partial": 0,
        "processed_empty": 0,
    }


def _extract_pydantic_location(
    exc: Exception, tb: str
) -> tuple[int | None, int | None]:
    """Best-effort line/column inside pydantic_code where the error originated."""
    if isinstance(exc, SyntaxError) and exc.filename in (None, "<pydantic_schema>"):
        return exc.lineno, exc.offset
    # build_model_from_code envolve erros de sintaxe num SchemaError e carrega
    # lineno/offset nele (o `compile`/exec antigo expunha um SyntaxError direto,
    # caminho que não existe mais). getattr evita acoplar o import do SchemaError.
    lineno = getattr(exc, "lineno", None)
    if isinstance(lineno, int):
        return lineno, getattr(exc, "offset", None)
    m = re.search(r'File "<pydantic_schema>", line (\d+)', tb)
    if m:
        return int(m.group(1)), None
    return None, None


def _persist_run_insert(sb, job_id: str, project_id: str, filter_mode: str) -> None:
    """Insert the initial 'running' row as soon as the job starts.

    Re-raise on failure: se o INSERT em llm_runs morrer silenciosamente, a run
    fica órfã (executa em memória mas não aparece na aba Execuções), o que já
    enganou o usuário no passado. Melhor falhar a request do /run e mostrar o
    erro de cara em vez de seguir uma execução invisível.
    """
    sb.table("llm_runs").insert(
        {
            "job_id": job_id,
            "project_id": project_id,
            "filter_mode": filter_mode,
            "status": "running",
            "phase": "loading",
            # heartbeat inicial. O save loop renova a cada ~2s (ver
            # _persist_run_progress); cleanup ativo (mark_stale_runs_as_error)
            # marca como erro runs cujo heartbeat ficou velho.
            "heartbeat_at": datetime.now(timezone.utc).isoformat(),
        }
    ).execute()


def _persist_run_progress(sb, job_id: str, jobs_state: dict) -> bool:
    """Persistir snapshot de counters + heartbeat em llm_runs.

    Chamado pelo save loop (throttle 2s) e a cada mudança de fase. Erros aqui
    são logados, não re-lançados: a run principal não deve abortar só porque
    uma atualização de progresso falhou. O próximo tick tenta de novo. Devolve
    se a gravação saiu.

    O `total` não entra aqui: é constante durante a run, e quem o grava é
    `_persist_run_snapshot` (o fecho da run o repete).
    """
    payload = {
        "processed_complete": jobs_state.get("processed_complete", 0),
        "processed_partial": jobs_state.get("processed_partial", 0),
        "processed_empty": jobs_state.get("processed_empty", 0),
        "progress": jobs_state.get("progress", 0),
        "heartbeat_at": datetime.now(timezone.utc).isoformat(),
    }
    # Fase: o fallback de status (backend reiniciado) lê daqui o que o cartão
    # mostra. Lida fora do `try` que só loga: um estado sem a chave perderia o
    # UPDATE inteiro, e sem heartbeat a run viva seria marcada como abandonada.
    # Sem fase, a coluna fica como está e o defeito aparece no log.
    phase = jobs_state.get("phase")
    if phase is None:
        logger.error(
            "Estado do job %s sem fase: o progresso segue sem atualizar a fase",
            job_id,
        )
    else:
        payload["phase"] = phase
    try:
        # Só em run viva: a fase de uma linha já encerrada (inclusive por
        # mark_stale_runs_as_error, com a run ainda rodando) não volta
        # para `processing`.
        sb.table("llm_runs").update(payload).eq("job_id", job_id).eq(
            "status", "running"
        ).execute()
    except Exception:
        logger.exception("Failed to UPDATE llm_runs progress for job %s", job_id)
        return False
    return True


def mark_stale_runs_as_error(sb, project_id: str) -> int:
    """Marcar como 'error' runs órfãs do projeto (sem heartbeat recente).

    Critério: status='running' e (heartbeat antigo OR heartbeat null com
    started_at antigo). O segundo caso cobre runs criadas antes desta
    migration que nunca terão heartbeat.

    Retorna o número de runs marcadas como erro. Idempotente.
    """
    now = datetime.now(timezone.utc)
    # 10 minutos sem heartbeat = morta. O heartbeat é renovado (throttle de
    # ~2s) a cada documento que volta do provider: na chamada única, quando o
    # documento é publicado; na via de lotes de campos, quando cada chamada
    # por lote devolve uma linha, embora a publicação dessa via só aconteça no
    # fim. Nas duas vias a renovação depende de algum documento voltar: o
    # canário, que vai sozinho, ou uma fila em que todos os documentos em voo
    # são lentos (Claude com thinking, OpenAI sob throttling) podem passar de
    # 5min sem update. 10min absorve esse caso sem deixar runs zumbis
    # pendurarem por muito tempo. 30min para runs sem heartbeat
    # (pré-migration) — conservador.
    heartbeat_cutoff_iso = (now - timedelta(minutes=10)).isoformat()
    started_cutoff_iso = (now - timedelta(minutes=30)).isoformat()

    error_msg = (
        "Execução abandonada (sem heartbeat — possivelmente o backend "
        "reiniciou ou a máquina hibernou)."
    )
    # PostgREST .or_ syntax: separa termos por vírgula; agrupa com and(...).
    # Assunção: timestamps de datetime.isoformat() não contêm vírgulas nem
    # parênteses — caracteres reservados pela sintaxe da .or_(). Hoje verdade
    # (ISO-8601 usa apenas dígitos, "-", "T", ":", "."), mas se algum dia for
    # migrado para um formato que possa conter esses chars, será preciso usar
    # .or_("...", reference_table=...) ou escapar adequadamente.
    or_clause = (
        f"heartbeat_at.lt.{heartbeat_cutoff_iso},"
        f"and(heartbeat_at.is.null,started_at.lt.{started_cutoff_iso})"
    )
    res = (
        sb.table("llm_runs")
        .update(
            {
                "status": "error",
                "phase": "error",
                "error_message": error_msg,
                "completed_at": now.isoformat(),
            }
        )
        .eq("project_id", project_id)
        .eq("status", "running")
        .or_(or_clause)
        .execute()
    )
    return len(res.data or [])


def _persist_run_snapshot(sb, job_id: str, project: dict, doc_count: int) -> None:
    """Backfill provider/model/pydantic snapshot after the project is loaded.

    Não engolir erro: se essa atualização falhar, a aba Execuções fica sem
    metadados da run e o usuário não consegue diagnosticar nada depois.
    """
    sb.table("llm_runs").update(
        {
            "llm_provider": project.get("llm_provider"),
            "llm_model": project.get("llm_model"),
            "document_count": doc_count,
            # O total que o cartão mostra em "progresso/total". Constante
            # durante a run, por isso sai aqui, antes da fase `processing`, e
            # não a cada gravação de progresso: o fallback de status (backend
            # reiniciado) nunca lê "5/0 documentos processados".
            "total": doc_count,
            "pydantic_code": project.get("pydantic_code"),
            # A rodada é capturada junto do restante do snapshot da execução.
            # Mesmo que o coordenador inicie outra rodada enquanto o provider
            # processa os documentos, todas as respostas desta run continuam
            # apontando para a rodada que estava ativa no início.
            "round_id": project.get("current_round_id"),
        }
    ).eq("job_id", job_id).execute()


def _persist_run_completion(
    sb,
    job_id: str,
    progress: int,
    total: int,
    warnings: list[str] | None = None,
    counters: dict | None = None,
) -> None:
    """Mark the run as completed. Errors here are logged but do not re-raise.

    Diferente de _persist_run_insert/_snapshot: aqui a execução já terminou e o
    payload já está em responses. Ressuscitar a exception levaria a `_persist_run_error`
    em cascata e duplicaria o registro de falha. Logar é suficiente.

    `counters` recebe dict com processed_complete/partial/empty para fechar
    o snapshot final consistente — sem isso, o último update via
    _persist_run_progress poderia ter ficado desatualizado em até 2s.
    """
    try:
        payload: dict = {
            "status": "completed",
            "phase": "completed",
            "progress": progress,
            "total": total,
            "completed_at": datetime.now(timezone.utc).isoformat(),
        }
        if counters:
            payload["processed_complete"] = counters.get("processed_complete", 0)
            payload["processed_partial"] = counters.get("processed_partial", 0)
            payload["processed_empty"] = counters.get("processed_empty", 0)
        # Persistir warnings de cobertura parcial reutilizando error_message
        # (evita migration). Motivo: llm_runs.error_message é o único campo
        # livre para texto diagnóstico pós-completion.
        if warnings:
            payload["error_message"] = "Warnings ({} doc(s)): {}".format(
                len(warnings), " | ".join(warnings[:20])
            )
        sb.table("llm_runs").update(payload).eq("job_id", job_id).execute()
    except Exception:
        logger.exception("Failed to UPDATE llm_runs completion for job %s", job_id)


def _persist_run_error(
    sb, job_id: str, exc: Exception, tb: str, counters: dict | None = None
) -> tuple[int | None, int | None]:
    line, col = _extract_pydantic_location(exc, tb)
    try:
        payload: dict = {
            "status": "error",
            "phase": "error",
            "error_message": str(exc),
            "error_type": type(exc).__name__,
            "error_traceback": tb,
            "error_line": line,
            "error_column": col,
            "completed_at": datetime.now(timezone.utc).isoformat(),
        }
        if counters:
            payload["processed_complete"] = counters.get("processed_complete", 0)
            payload["processed_partial"] = counters.get("processed_partial", 0)
            payload["processed_empty"] = counters.get("processed_empty", 0)
            # O progresso fecha junto: a última gravação dele pode ter ficado
            # para trás no throttle, e a linha diria "0/N" com um processado.
            if "progress" in counters:
                payload["progress"] = counters["progress"]
        sb.table("llm_runs").update(payload).eq("job_id", job_id).execute()
    except Exception:
        logger.exception("Failed to UPDATE llm_runs error for job %s", job_id)
    return line, col


def _answers_have_content(answers: dict) -> bool:
    """True se algum field tem valor significativo. Espelha
    LlmResponseRow.classifyResponse no frontend para counters consistentes.
    """
    for v in answers.values():
        if v is None:
            continue
        if isinstance(v, str):
            if v.strip():
                return True
        elif isinstance(v, list):
            if v:
                return True
        elif isinstance(v, dict):
            if v:
                return True
        else:
            return True
    return False


def _is_nan(val) -> bool:
    """True se val for um float NaN. Outros tipos não são considerados NaN.

    Necessário porque dataframeit deixa np.nan em rows com erro, e bool(NaN)
    é True em Python — sem essa guarda, NaN passaria como "preenchido".
    Usa math.isnan em vez de pd.isna para não puxar pandas no boot da API.
    """
    return isinstance(val, float) and math.isnan(val)


def _is_missing_scalar(val: Any) -> bool:
    """True para None, float NaN (incl. np.nan) e sentinelas NA do pandas.

    Evita importar pandas no boot só para checar células vazias; quando pandas
    já está carregado (runs reais ou testes com DataFrame/pd.NA), delega a
    `pd.isna` para cobrir também `pd.NA` e `pd.NaT`.
    """
    if val is None:
        return True
    if isinstance(val, (str, bool, int)):
        return False
    if isinstance(val, float):
        return math.isnan(val)
    pd_mod = sys.modules.get("pandas")
    if pd_mod is not None:
        try:
            return bool(pd_mod.isna(val))
        except (TypeError, ValueError):
            return False
    return False


def _extract_answers_from_row(row, model_class) -> tuple[dict, dict]:
    """Extrai answers e justifications de uma row do result_df.

    Itera sobre `model_class.model_fields` (não sobre as colunas da row) para
    descartar colunas internas do dataframeit (`_dataframeit_status`,
    `_error_details`) e qualquer extra que o provider tenha incluído.

    Filtra NaN explicitamente — sem isso, rows que dataframeit marcou como
    erro (que vêm com NaN nos campos) entrariam em `answers` como "preenchido".

    Tipos: listas são preservadas como listas (o JSONB da coluna `answers`
    aceita arrays); todos os outros tipos primitivos (int, bool, float, etc.)
    são convertidos para `str` via `str(val)`. Isso é intencional — o frontend
    (`formatValue` em LlmResponseRow.tsx) e o pipeline de comparação tratam
    answers como strings, então normalizar aqui evita ramos especiais
    downstream. Se algum dia precisar do tipo original, será preciso revisitar
    LlmResponseRow + classify.ts em conjunto.
    """
    answers: dict = {}
    justifications: dict = {}
    generated_justification_fields = _generated_justification_fields(model_class)

    for field_name in model_class.model_fields:
        if field_name in generated_justification_fields:
            continue
        val = row.get(field_name)
        if val is not None and not _is_nan(val):
            if isinstance(val, list):
                answers[field_name] = val
            else:
                answers[field_name] = str(val)

        just_col = f"{field_name}{_JUSTIFICATION_FIELD_SUFFIX}"
        # `just_col in row` aceita tanto dict quanto pandas.Series; truthy
        # check em conjunto com _is_nan cobre None, "", e NaN.
        if just_col in generated_justification_fields and just_col in row:
            jval = row[just_col]
            if jval and not _is_nan(jval):
                justifications[field_name] = str(jval)

    return answers, justifications


def _build_llm_error_message(
    *,
    dfi_error: str | None,
    is_empty: bool,
    is_partial: bool,
    dfi_status,
    pre_prune_keys: list[str],
    post_prune_keys: list[str],
    answered_count: int,
    active_expected_count: int,
) -> str | None:
    """Monta a mensagem para responses.llm_error a partir do diagnóstico.

    Hierarquia (ordem importa):
    1. Erro cru do dataframeit (timeout, parse, structured-output null)
    2. answers vazio após prune (LLM trouxe os campos mas evaluate_condition
       zerou) ou LLM trouxe vazio direto
    3. Cobertura baixa (LLM já chega com poucos campos)
    Retorna None quando a resposta está saudável.
    """
    if dfi_error:
        return f"dataframeit: {dfi_error}"
    if is_empty:
        return (
            f"answers vazio após prune; pre_prune_keys={pre_prune_keys}; "
            f"dfi_status={dfi_status}"
        )
    if is_partial:
        return (
            f"cobertura baixa ({answered_count}/{active_expected_count}); "
            f"pre_prune_keys={pre_prune_keys}; "
            f"post_prune_keys={post_prune_keys}"
        )
    return None


@dataclass(frozen=True)
class _RunMetadata:
    """Metadados invariantes por run, compartilhados entre todas as rows.

    Agrupa os campos que antes eram passados soltos como kwargs duplicados
    em `_process_and_save_rows` e `_build_llm_response_row` — um campo novo
    de metadado passa a ser adicionado em 1 lugar (a dataclass) em vez de 2
    assinaturas + 2 call sites.
    """

    project_id: str
    round_id: str
    llm_provider: str
    llm_model: str
    pydantic_hash: str
    answer_field_hashes: dict[str, str | None]
    schema_version_major: int
    schema_version_minor: int
    schema_version_patch: int


@dataclass(frozen=True)
class _PreparedLlmModel:
    model_class: object
    nested_field_map: dict
    # Lidas antes do achatamento: o pai de um composto condicional some do
    # modelo achatado, mas é por ele que a resposta reconstruída é podada.
    field_conditions: dict


@dataclass(frozen=True)
class _DataframeitRunConfig:
    parallel_requests: int
    rate_limit_delay: float
    partial_coverage_threshold: float
    run_failure_threshold: float
    model_kwargs: dict
    dfi_kwargs: dict


DATAFRAMEIT_PARAMS = {
    "api_key",
    "max_retries",
    "base_delay",
    "max_delay",
    "track_tokens",
    "use_search",
    "search_provider",
    "search_per_field",
    "max_results",
    "search_depth",
    "search_groups",
    "save_trace",
    "resume",
    "reprocess_columns",
    "status_column",
}


def _pydantic_code_hash(pydantic_code: str) -> str:
    """O `pydantic_hash` do código: sha256 do texto UTF-8, 16 primeiros hex.

    É a mesma regra que `commit_project_schema` aplica no banco ao salvar o
    schema. As duas precisam bater: o runner regrava `projects.pydantic_hash` ao
    fim da run e carimba o hash em cada resposta LLM, e resposta legada sem
    `answer_field_hashes` só se liga ao schema por ele. O contrato está em
    tests/integration/test_pydantic_hash_contract.py.
    """
    return hashlib.sha256(pydantic_code.encode()).hexdigest()[:16]


def _persist_project_pydantic_hash(sb, project_id: str, pydantic_hash: str) -> None:
    sb.table("projects").update({"pydantic_hash": pydantic_hash}).eq(
        "id", project_id
    ).execute()


def _build_llm_response_row(
    *,
    run: _RunMetadata,
    doc_id: str,
    answers: dict,
    justifications: dict | None,
    is_partial: bool,
    job_id: str,
    llm_error_msg: str | None,
) -> dict:
    """Monta o dict de insert em `responses` para uma resposta LLM.

    Extraído para teste unitário (tests/test_llm_runner_response_row.py): a
    construção do payload era inline no save loop e gravava `pydantic_hash` mas
    NÃO a versão semver, deixando toda resposta LLM com schema_version NULL — o
    que cegava o filtro de versão da aba Comparar (B1 do PR de mistura de
    versões).
    """
    return {
        "project_id": run.project_id,
        "round_id": run.round_id,
        "document_id": doc_id,
        "respondent_type": "llm",
        "respondent_name": f"{run.llm_provider}/{run.llm_model}",
        "answers": answers,
        "justifications": justifications if justifications else None,
        # is_latest: respostas parciais já nascem como False para não
        # poluírem Comparar (ver PR #65). Para respostas completas, a RPC de
        # publicação troca o latest anterior e grava a outbox atomicamente.
        "is_latest": not is_partial,
        # is_partial: imutável após o insert. Preserva o classificador
        # "cobertura baixa" mesmo depois que uma run posterior supersede esta
        # resposta (ver migration 20260425000000).
        "is_partial": is_partial,
        "pydantic_hash": run.pydantic_hash,
        "answer_field_hashes": run.answer_field_hashes,
        # Correlaciona a resposta com a execução que a produziu para a aba
        # LLM > Respostas (ver migration 20260424000000).
        "llm_job_id": job_id,
        # Diagnóstico por documento (ver migration 20260504000002). Null quando
        # a resposta é saudável; senão traz o motivo real.
        "llm_error": llm_error_msg,
        # Versão semver do schema no momento do insert (B1). Grava também
        # version_inferred_from="live_save" — a versão foi capturada ao vivo do
        # projeto, igual ao caminho humano (frontend/src/actions/responses.ts);
        # isso faz o backfill (actions/schema.ts) PULAR estas linhas em vez de
        # re-inferir por hash/timestamp e sobrescrever a versão correta.
        "schema_version_major": run.schema_version_major,
        "schema_version_minor": run.schema_version_minor,
        "schema_version_patch": run.schema_version_patch,
        "version_inferred_from": "live_save",
    }


# Prompt-base exigente usado quando o campo não traz um
# `justification_prompt` próprio no schema. Obriga o LLM a ancorar a
# justificativa em um trecho textual do documento, em vez de produzir uma
# explicação vaga. {name} é substituído pelo nome do campo.
DEFAULT_JUSTIFICATION_PROMPT = (
    "Justificativa para a resposta de '{name}'. OBRIGATÓRIO: (1) cite "
    "textualmente, entre aspas, o trecho do documento que embasa a "
    "resposta; (2) explique em uma ou duas frases como esse trecho leva à "
    "resposta escolhida. Se nenhum trecho específico embasar a resposta, "
    "declare isso explicitamente e explique o raciocínio com base na "
    "ausência."
)


def _generated_justification_fields(model_class) -> frozenset[str]:
    """Return fields created by _extend_model_with_justifications."""
    return getattr(model_class, _GENERATED_JUSTIFICATION_FIELDS_ATTR, frozenset())


def _extend_model_with_justifications(model_class):
    """Add a justification field for each existing field in the model.

    O texto-base do prompt da justificativa vem de
    ``json_schema_extra['justification_prompt']`` quando o coordenador o
    configurou no schema (ver #88); caso contrário usa
    ``DEFAULT_JUSTIFICATION_PROMPT``, que exige citação textual do trecho do
    documento. O placeholder ``{name}`` é substituído pelo nome do campo.
    """
    from pydantic import Field, create_model

    extra_fields = {}
    for name, info in model_class.model_fields.items():
        extra = extract_json_schema_extra(info)
        custom = extra.get("justification_prompt")
        if isinstance(custom, str) and custom.strip():
            base = custom.strip()
            # Permite {name} no texto custom; se o coordenador usou outras
            # chaves (ou chaves não intencionais), cai no texto literal.
            try:
                desc = base.format(name=name)
            except (KeyError, IndexError, ValueError):
                desc = base
        else:
            desc = DEFAULT_JUSTIFICATION_PROMPT.format(name=name)
        just_name = f"{name}{_JUSTIFICATION_FIELD_SUFFIX}"
        if just_name in model_class.model_fields:
            raise ValueError(
                f"O campo gerado de justificativa '{just_name}' colide com "
                "um campo existente no schema. Renomeie o campo existente."
            )
        extra_fields[just_name] = (str, Field(description=desc))
    extended_model = create_model(
        f"{model_class.__name__}WithJustifications",
        __base__=model_class,
        **extra_fields,
    )
    setattr(
        extended_model,
        _GENERATED_JUSTIFICATION_FIELDS_ATTR,
        frozenset(extra_fields),
    )
    return extended_model


# Chaves de `json_schema_extra` que a biblioteca dataframeit lê com sentido
# próprio. Cópia de `_LIBRARY_EXTRA_KEYS` em `dataframeit/agent.py`, que é
# privado; o teste de paridade em test_llm_schema_extra.py acusa a divergência
# quando a biblioteca for atualizada.
_DATAFRAMEIT_EXTRA_KEYS = frozenset(
    {
        "condition",
        "depends_on",
        "prompt",
        "prompt_replace",
        "prompt_append",
        "search_depth",
        "max_results",
        "max_search_calls",
    }
)


def _strip_internal_schema_extra(model_class):
    """Tira do modelo que vai ao provider as chaves internas de `json_schema_extra`.

    O provider serializa o JSON Schema inteiro do modelo, e `json_schema_extra`
    entra inline em cada propriedade. As chaves que o gerador grava ali (`id`,
    `help_text`, `visible_if`, `target`, `options`...) são metadado de produto,
    lido por nós antes e depois da chamada; no schema enviado só inflam o
    payload (#697). O que o modelo deve ler está em `description`, que fica.

    Ficam apenas as chaves que a própria biblioteca dataframeit lê
    (`_DATAFRAMEIT_EXTRA_KEYS`): ela as consome e as tira do schema por conta
    própria, e removê-las aqui desligaria em silêncio a configuração de busca
    de um código escrito à mão.

    Tem de ser a última etapa de `_prepare_llm_model`: a leitura das condições
    e de `justification_prompt` depende das chaves que saem aqui. O
    `pydantic_code` e o `pydantic_fields` não são tocados — o filtro vale só
    para a classe montada para a chamada. Como em `_filter_model_for_llm`, a
    classe é refeita sobre `BaseModel`: só campos e anotações sobrevivem.
    """
    from pydantic import BaseModel, create_model

    fields: dict = {}
    changed = False
    for name, info in model_class.model_fields.items():
        annotation = _strip_annotation(info.annotation)
        extra = extract_json_schema_extra(info)
        kept = {k: v for k, v in extra.items() if k in _DATAFRAMEIT_EXTRA_KEYS}
        if len(kept) != len(extra):
            changed = True
            original = info
            info = copy(original)
            info.json_schema_extra = kept or None
            # copy() compartilha `_attributes_set`, de onde o Pydantic remonta
            # o campo no create_model; sem ajustar, as chaves voltariam por ali.
            attributes = dict(getattr(original, "_attributes_set", {}))
            if kept:
                attributes["json_schema_extra"] = kept
            else:
                attributes.pop("json_schema_extra", None)
            info._attributes_set = attributes
        changed = changed or annotation != info.annotation
        fields[name] = (annotation, info)

    if not changed:
        return model_class

    stripped = create_model(model_class.__name__, __base__=BaseModel, **fields)
    setattr(
        stripped,
        _GENERATED_JUSTIFICATION_FIELDS_ATTR,
        _generated_justification_fields(model_class),
    )
    return stripped


def _strip_annotation(annotation):
    """A anotação com os submodelos limpos por `_strip_internal_schema_extra`.

    O achatamento só expande `BaseModel` direto ou `Optional[BaseModel]`; o
    submodelo dentro de lista, que código escrito à mão pode trazer, segue para
    o provider em `$defs` com o `json_schema_extra` dos seus campos.
    """
    from pydantic import BaseModel

    origin = get_origin(annotation)
    if origin is list:
        return list[_strip_annotation(get_args(annotation)[0])]
    if origin is Union:
        return Union[tuple(_strip_annotation(a) for a in get_args(annotation))]  # type: ignore[misc]
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return _strip_internal_schema_extra(annotation)
    return annotation


# Separador usado para achatar nested BaseModels em top-level (ver
# _flatten_nested_basemodels abaixo). Dois underscores minimizam colisão com
# nomes de campo reais (q2_id_..., q24a_...).
_NESTED_FLATTEN_SEP = "__"


def _flatten_nested_basemodels(model_class):
    """Expande fields cujo tipo é um BaseModel em campos top-level.

    Motivação: alguns providers (Gemini em especial) achatam silenciosamente
    subfields de BaseModel aninhado no topo do JSON de saída. Como os
    subfields desses modelos costumam ter defaults (Optional[str]=None),
    o Pydantic aceita o dict vazio para o BaseModel pai sem erro, e a
    resposta é persistida com quase nenhum campo real. Achatar antes de
    enviar ao LLM elimina essa classe de falha silenciosa.

    Retorna (FlatModel, field_map) onde field_map[original_name] é uma
    lista de (flat_name, sub_name) usada para reconstruir o dict aninhado
    após o parse. Quando nenhum field é BaseModel, retorna o próprio
    model_class com field_map vazio.
    """
    from pydantic import BaseModel, create_model

    flat_fields: dict = {}
    field_map: dict[str, list[tuple[str, str]]] = {}

    for name, info in model_class.model_fields.items():
        # Campo composto com condição sai do gerador como
        # `Optional[_<nome>_fields] = None` (#525).
        ann = unwrap_optional(info.annotation)
        if (
            isinstance(ann, type)
            and issubclass(ann, BaseModel)
            and ann is not BaseModel
        ):
            parent_optional = ann is not info.annotation
            field_map[name] = []
            for sub_name, sub_info in ann.model_fields.items():
                flat_name = f"{name}{_NESTED_FLATTEN_SEP}{sub_name}"
                flat_fields[flat_name] = (
                    _optional_field(sub_info)
                    if parent_optional and sub_info.is_required()
                    else (sub_info.annotation, sub_info)
                )
                field_map[name].append((flat_name, sub_name))
        else:
            flat_fields[name] = (info.annotation, info)

    if not field_map:
        return model_class, field_map

    flat_model = create_model(
        f"{model_class.__name__}Flat",
        __base__=BaseModel,
        **flat_fields,
    )
    return flat_model, field_map


def _optional_field(info):
    """`(Optional[X], info com default None)`, sem tocar o FieldInfo original.

    O pai opcional podia vir nulo inteiro do LLM. Achatado, cada subcampo
    herda essa opção: um subcampo `str` obrigatório de um pai oculto obrigaria
    o provider a inventar um valor que a poda condicional jogaria fora.
    """
    optional_info = copy(info)
    optional_info.default = None
    return Optional[info.annotation], optional_info


def _filter_model_for_llm(model_class):
    """Return a model class excluding fields that should not be sent to the LLM.

    A field is excluded when its ``target`` is either ``"none"`` (hidden from
    everyone) or ``"human_only"``. The target is read from the compiled code
    (``json_schema_extra``), not from ``projects.pydantic_fields``: the code is
    the source of truth and the JSON can lag behind it (#747). Returns the
    original ``model_class`` unchanged when no fields need to be excluded.

    Note: the filtered model is created with ``__base__=BaseModel``, so any
    custom ``model_config`` or validators on the original class are not
    preserved. This is acceptable because ``dataframeit`` only inspects the
    schema (fields + annotations). If custom validators become relevant,
    switch to ``__base__=model_class`` and drop excluded fields differently.
    """
    from pydantic import BaseModel, create_model

    excluded_names = {
        name
        for name, info in model_class.model_fields.items()
        if field_target(extract_json_schema_extra(info)) in ("none", "human_only")
    }
    if not excluded_names:
        return model_class

    kept: dict = {}
    for name, info in model_class.model_fields.items():
        if name in excluded_names:
            continue
        kept[name] = (info.annotation, info)

    return create_model(
        f"{model_class.__name__}ForLLM",
        __base__=BaseModel,
        **kept,
    )


def _compile_model(pydantic_code: str):
    """Compile Pydantic code and return the model class.

    Constrói a classe a partir do AST validado (allowlist), sem exec — mesma
    via de compile_pydantic. Ver services/pydantic_compiler.build_model_from_code.
    """
    return build_model_from_code(pydantic_code)


def _build_prompt(
    project_description: str | None,
    prompt_template: str | None,
) -> str:
    """Assemble the final prompt from project metadata + additional instructions."""
    parts = [
        "Voce e um assistente de pesquisa especializado em analise de conteudo.",
        "Analise o documento fornecido e responda as perguntas de classificacao.",
        "",
        "## Instrucoes gerais",
        "- Leia o documento completo antes de classificar.",
        "- Baseie suas respostas exclusivamente no conteudo do documento.",
        "- Se houver ambiguidade, escolha a opcao mais conservadora.",
        "- Para campos de texto, seja conciso e objetivo.",
    ]

    if project_description and project_description.strip():
        parts.append("")
        parts.append("## Contexto do estudo")
        parts.append(project_description.strip())

    if prompt_template and prompt_template.strip():
        parts.append("")
        parts.append("## Instrucoes adicionais")
        parts.append(prompt_template.strip())

    return "\n".join(parts)


# Linhas pedidas por página em `_select_all`: o `max-rows` padrão do PostgREST
# no Supabase.
_SELECT_PAGE_SIZE = 1000


# Ids por requisição quando a leitura se restringe a uma lista de ids. O filtro
# `in` vai inteiro na query string, e uma seleção de milhares de ids estouraria
# o limite de tamanho de requisição dos proxies na frente do PostgREST (8 KB é
# comum). 100 UUIDs ocupam cerca de 4 KB.
_ID_BATCH_SIZE = 100


# Lotes de ids lidos ao mesmo tempo em `_select_all`. Os lotes são
# independentes, e em sequência a latência somava uma ida e volta por lote (200
# lotes numa run de 20 mil documentos escolhidos a dedo). O teto vale para o
# processo, e não por run: as runs não multiplicam as leituras simultâneas no
# PostgREST. É um semáforo, e não um pool compartilhado, para que uma run de
# 200 lotes não ponha a de 2 no fim da fila: os lotes de cada chamada disputam
# as vagas.
_ID_BATCH_WORKERS = 4
_ID_BATCH_SLOTS = threading.BoundedSemaphore(_ID_BATCH_WORKERS)


# Fração do escopo escolhida a partir da qual a segunda fase de
# `_load_documents_for_run` pode ler o escopo paginado e descartar em Python os
# não escolhidos, em vez de pedir os escolhidos em lotes de `_ID_BATCH_SIZE`.
# Uma página traz `_SELECT_PAGE_SIZE` linhas e um lote só `_ID_BATCH_SIZE`: com
# 19.999 pendentes de 20 mil, os lotes são 200 requisições, e o escopo, 21. O
# preço é baixar o texto dos descartados, que a fração limita a 10% do escopo.
_SCOPE_READ_MIN_FRACTION = 0.9


def _scope_read_is_cheaper(n_scope: int, n_chosen: int, min_fraction: float) -> bool:
    """Se ler o escopo inteiro custa menos que pedir os escolhidos em lotes.

    Conta como `_read_pages` pede: o escopo custa as páginas com linhas mais a
    vazia que encerra a leitura; os lotes, um pedido cada (o lote completo
    dispensa a página vazia). Conta pedidos, a carga no PostgREST, e não
    latência: os lotes saem em paralelo, as páginas não, e isso não muda o
    número de pedidos. Num escopo pequeno, um lote só sai mais barato
    mesmo com quase tudo escolhido.
    """
    scope_requests = math.ceil(n_scope / _SELECT_PAGE_SIZE) + 1
    batch_requests = math.ceil(n_chosen / _ID_BATCH_SIZE)
    return n_chosen >= min_fraction * n_scope and scope_requests < batch_requests


def _select_all(
    build_query: Callable[[], Any],
    ids: list[str] | None = None,
    id_batch_size: int = _ID_BATCH_SIZE,
) -> list:
    """Todas as linhas de uma leitura, em ordem de `id` e sem o teto do PostgREST.

    Sem `.order(...)` o Postgres não garante ordem de retorno, e sem paginação
    o PostgREST corta a resposta no `max-rows` sem avisar — e quais linhas
    sobrevivem ao corte depende da mesma ordem não especificada (issue #693).

    A query tem de selecionar `id`. A paginação é por chave (`id` maior que o
    último lido), e não por offset: uma linha excluída ou inserida durante a
    leitura não desloca as páginas seguintes, então nenhum documento é pulado
    nem lido duas vezes (e pago duas vezes). A leitura só para na página
    vazia, e não na página curta, para que um `max-rows` do servidor menor que
    `_SELECT_PAGE_SIZE` não volte a cortar em silêncio. `build_query` monta a
    query do zero a cada página porque o builder do postgrest-py é mutável e
    acumula parâmetros.

    Com `ids`, a leitura se restringe a eles, num filtro `in` fatiado em lotes
    de `id_batch_size`. Os lotes saem dos ids ordenados, então o resultado
    continua em ordem de `id`. `ids=[]` não lê nada. Os lotes são lidos em
    paralelo, até `_ID_BATCH_WORKERS` ao mesmo tempo no processo.
    """
    if ids is None:
        return _read_pages(build_query)
    unique_ids = sorted(set(ids))
    batches = [
        unique_ids[start : start + id_batch_size]
        for start in range(0, len(unique_ids), id_batch_size)
    ]

    def read_batch(batch: list[str]) -> list:
        with _ID_BATCH_SLOTS:
            return _read_pages(
                lambda: build_query().in_("id", batch), at_most=len(batch)
            )

    if len(batches) <= 1:
        return read_batch(batches[0]) if batches else []
    # `map` devolve na ordem dos lotes, e não na de conclusão: o resultado
    # segue em ordem de `id`. A falha de um lote sobe ao ler o resultado dele.
    workers = min(_ID_BATCH_WORKERS, len(batches))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return [row for rows in pool.map(read_batch, batches) for row in rows]


def _read_pages(build_query: Callable[[], Any], at_most: int | None = None) -> list:
    """O laço de páginas de `_select_all`.

    `at_most` é o máximo de linhas que a query pode devolver (os ids de um
    lote). Atingido, a leitura acaba sem pedir a página vazia.
    """
    rows: list = []
    while True:
        query = build_query()
        if rows:
            query = query.gt("id", rows[-1]["id"])
        page = query.order("id").limit(_SELECT_PAGE_SIZE).execute().data
        if not page:
            return rows
        rows.extend(page)
        if at_most is not None and len(rows) >= at_most:
            return rows


def _llm_response_count(candidate: dict) -> int:
    # Forma do count embutido do PostgREST: `"responses": [{"count": n}]`.
    return candidate["responses"][0]["count"]


def _choose_document_ids(
    candidates: list[dict],
    filter_mode: str,
    max_response_count: int | None,
    sample_size: int | None,
    sample_seed: str,
) -> list[str]:
    """Os ids dos candidatos que a run processa, conforme o filter_mode."""
    if filter_mode == "pending":
        candidates = [c for c in candidates if _llm_response_count(c) == 0]
    elif filter_mode == "max_responses" and max_response_count is not None:
        candidates = [
            c for c in candidates if _llm_response_count(c) <= max_response_count
        ]
    elif filter_mode == "random_sample" and sample_size is not None:
        if len(candidates) > sample_size:
            # Semente = job_id, que fica gravado em llm_runs: a amostra de uma
            # run é reproduzível a partir do registro dela, e runs diferentes
            # continuam sorteando amostras diferentes. Depende de `candidates`
            # vir em ordem de `id`, o que `_select_all` garante.
            candidates = random.Random(sample_seed).sample(candidates, sample_size)
    return [c["id"] for c in candidates]


def _pop_threshold(llm_kwargs: dict, key: str, default: float) -> float:
    raw = llm_kwargs.pop(key, None)
    if raw is None:
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        logger.warning(
            "llm_kwargs['%s']=%r não é número, usando default %s",
            key,
            raw,
            default,
        )
        return default
    if not 0 <= value <= 1:
        logger.warning(
            "llm_kwargs['%s']=%s fora de [0,1], usando default %s",
            key,
            value,
            default,
        )
        return default
    return value


# Documentos em voo ao mesmo tempo quando o projeto não escolheu outro valor.
# Com a fila contínua do dataframeit (uma chamada só, que repõe o worker assim
# que um documento volta), a vazão é parallel_requests ÷ latência média. Medido
# no gemini-3.8-flash com raciocínio alto, a latência fica em ~90 s por
# documento: 20 em voo dão ~13 documentos/min e ~US$ 7,6 a cada 10 min, abaixo
# do teto de gasto de US$ 10 por 10 min do Tier 1 do Google. Acima de ~25 o
# teto bate e o provider passa a recusar. Chave ausente em llm_kwargs significa
# este default, e é por isso que mudá-lo não pede migration. O frontend espelha
# o valor em DEFAULT_PARALLEL_REQUESTS (frontend/src/lib/model-registry.ts), e
# um teste de lá lê esta linha para amarrar os dois.
DEFAULT_PARALLEL_REQUESTS = 20


# Prazo, em segundos, de cada chamada ao modelo quando o projeto não manda
# `timeout` em llm_kwargs. Sem ele, as classes de chat do langchain (Google,
# OpenAI e Anthropic) passam `timeout=None` ao SDK e esperam para sempre: numa
# rodada de 268 documentos, uma conexão muda com o Google deixou a rodada
# parada por 49 minutos. Com prazo, a leitura pendurada vira exceção e cai no
# retry, que refaz a chamada numa conexão nova. O prazo do httpx é por leitura,
# não pela chamada inteira: pega a conexão muda, não a resposta que goteja.
#
# 600 s dá folga de mais de três vezes sobre a chamada mais longa medida em
# produção (175 s, gemini-3.8-flash com raciocínio alto), para não cortar
# documento legítimo, que entraria em retry e pagaria a chamada de novo.
# tests/test_llm_call_timeout.py prova que cada provider do registro aceita o
# nome `timeout`.
#
# O default mora aqui, e não no dataframeit, porque na biblioteca um modelo
# lento pode legitimamente passar disso; o GUI conhece os modelos que oferece.
DEFAULT_LLM_CALL_TIMEOUT_SECONDS = 600


def _normalize_llm_kwargs(llm_kwargs: dict) -> _DataframeitRunConfig:
    parallel_requests = llm_kwargs.pop("parallel_requests", DEFAULT_PARALLEL_REQUESTS)
    rate_limit_delay = llm_kwargs.pop("rate_limit_delay", 0.5)
    partial_coverage_threshold = _pop_threshold(
        llm_kwargs, "partial_coverage_threshold", 0.5
    )
    run_failure_threshold = _pop_threshold(llm_kwargs, "run_failure_threshold", 0.3)
    model_kwargs = {k: v for k, v in llm_kwargs.items() if k not in DATAFRAMEIT_PARAMS}
    # `setdefault`, e não atribuição: um `timeout` gravado no projeto vence o
    # default, inclusive `None` explícito para desligar o prazo.
    model_kwargs.setdefault("timeout", DEFAULT_LLM_CALL_TIMEOUT_SECONDS)
    dfi_kwargs = {k: v for k, v in llm_kwargs.items() if k in DATAFRAMEIT_PARAMS}
    dfi_kwargs.pop("resume", None)
    return _DataframeitRunConfig(
        parallel_requests=parallel_requests,
        rate_limit_delay=rate_limit_delay,
        partial_coverage_threshold=partial_coverage_threshold,
        run_failure_threshold=run_failure_threshold,
        model_kwargs=model_kwargs,
        dfi_kwargs=dfi_kwargs,
    )


def _prepare_llm_model(
    pydantic_code: str,
    include_justifications: bool,
) -> _PreparedLlmModel:
    model_class = _compile_model(pydantic_code)
    if not model_class:
        raise RuntimeError("Nenhuma classe BaseModel encontrada no código Pydantic.")
    model_class = _filter_model_for_llm(model_class)
    field_conditions = extract_field_conditions(model_class)
    model_class, nested_field_map = _flatten_nested_basemodels(model_class)
    if include_justifications:
        model_class = _extend_model_with_justifications(model_class)
    model_class = _strip_internal_schema_extra(model_class)
    return _PreparedLlmModel(
        model_class=model_class,
        nested_field_map=nested_field_map,
        field_conditions=field_conditions,
    )


def _load_documents_for_run(
    sb,
    project_id: str,
    document_ids: list[str] | None,
    filter_mode: str,
    max_response_count: int | None,
    sample_size: int | None,
    sample_seed: str,
    scope_read_min_fraction: float = _SCOPE_READ_MIN_FRACTION,
) -> list[dict]:
    """Os documentos que a run processa, com o `text` só dos escolhidos.

    Fora do modo "all", a leitura tem 2 fases: primeiro só os ids (com a
    contagem de respostas LLM, nos modos que filtram por ela), para escolher
    a amostra ou os pendentes; depois o `text` só dos escolhidos. Uma amostra
    de 10 num projeto de 20 mil documentos não baixa os 20 mil textos.
    Com quase todo o escopo escolhido, a segunda fase lê o escopo paginado e
    descarta o resto (ver `_SCOPE_READ_MIN_FRACTION`).
    """

    # O escopo de um documento são os dois filtros juntos, e não só o soft
    # delete: `excluded_at` é a exclusão já aprovada pelo coordenador, e
    # `exclusion_pending_at` é o pedido do pesquisador ainda em revisão,
    # derivado por trigger de project_comments
    # (20260702190000_documents_exclusion_pending). Toda leitura de documents
    # para processamento aplica os dois, inclusive a segunda fase: um
    # documento excluído entre as fases sai da run. A tela LLM -> Configurar
    # conta pelos dois campos, e um filtro a menos aqui faz a run processar
    # mais documentos do que a tela anunciou.
    def in_scope(columns: str):
        return (
            sb.table("documents")
            .select(columns)
            .eq("project_id", project_id)
            .is_("excluded_at", "null")
            .is_("exclusion_pending_at", "null")
        )

    full_documents = partial(in_scope, "id, text, title, external_id")
    if filter_mode == "all":
        return _select_all(full_documents, document_ids)

    candidates_query: Callable[[], Any] = partial(in_scope, "id")
    if filter_mode in ("pending", "max_responses"):
        # Conta no banco, pelo count embutido do PostgREST, as respostas LLM
        # vigentes de cada documento. Os filtros `responses.*` restringem as
        # linhas contadas, e não os documentos.
        def candidates_query():
            return (
                in_scope("id, responses(count)")
                .eq("responses.project_id", project_id)
                .eq("responses.respondent_type", "llm")
                .eq("responses.is_latest", True)
            )

    candidates = _select_all(candidates_query, document_ids)
    chosen_ids = _choose_document_ids(
        candidates,
        filter_mode,
        max_response_count,
        sample_size,
        sample_seed,
    )
    if len(chosen_ids) == len(candidates):
        # Nada filtrado: a mesma leitura do modo "all", que pagina o escopo em
        # vez de pedir os ids em lotes. Um documento criado entre as fases
        # entra na run por aqui, como entraria numa leitura de fase única.
        return _select_all(full_documents, document_ids)
    # Com `document_ids`, a leitura do escopo também iria em lotes de ids, e
    # mais lotes que os dos escolhidos: só sem seleção ela economiza.
    if document_ids is None and _scope_read_is_cheaper(
        len(candidates), len(chosen_ids), scope_read_min_fraction
    ):
        rows = _select_all(full_documents)
    else:
        rows = _select_all(full_documents, chosen_ids)
    by_id = {d["id"]: d for d in rows}
    # A ordem é a da escolha: a da amostra sorteada, ou a de `id` nos demais
    # modos.
    return [by_id[i] for i in chosen_ids if i in by_id]


def _expected_llm_fields(model_class) -> set[str]:
    expected_llm_fields = set()
    generated_justification_fields = _generated_justification_fields(model_class)
    for name in model_class.model_fields:
        if name in generated_justification_fields:
            continue
        if _NESTED_FLATTEN_SEP in name:
            expected_llm_fields.add(name.split(_NESTED_FLATTEN_SEP, 1)[0])
        else:
            expected_llm_fields.add(name)
    return expected_llm_fields


def _canary_provider_error(frame: pd.DataFrame) -> str | None:
    """A mensagem de erro do provider se TODAS as linhas do frame falharam.

    Só constata a falha; não a classifica. A classificação — configuração
    errada versus azar naquele documento — é feita por experimento em
    `_probe_schema`, porque nenhuma leitura do texto do erro dá a resposta.

    O critério textual que existia aqui consultava `NON_RECOVERABLE_ERRORS` do
    dataframeit, e errava nos dois sentidos (ver issue #692). Deixava passar a
    recusa de schema medida em produção, porque `INVALID_ARGUMENT` não casa
    com o padrão `InvalidArgument` por causa do underscore; e, na direção
    oposta, teria matado a run inteira por um `BadRequestError` de um único
    documento — a tupla responde "vale repetir esta linha?", uma pergunta por
    documento, e estava sendo usada para decidir "a run está mal
    configurada?", uma pergunta sobre a run.

    Quem responde "esta linha falhou?" é `_row_error`, pelo status: a
    presença de `_error_details` não basta, porque sucesso após retry também
    a preenche.
    """
    if frame.empty:
        return None
    first_error: str | None = None
    for _, row in frame.iterrows():
        dfi_error = _row_error(row)
        if dfi_error is None:
            return None
        if first_error is None:
            first_error = dfi_error
    return first_error


# Sonda: um documento sintético, curto e sem particularidade nenhuma. O id não
# colide com uuid de documento real, e o frame da sonda nunca chega a
# _process_and_save_rows — é descartado assim que o erro é lido.
_PROBE_DOC_ID = "__schema_probe__"
_PROBE_TEXT = "Documento de teste."


def _is_transient(message: str) -> bool:
    """O provider declarou falha passageira (429, timeout, 5xx)?

    Consulta `RECOVERABLE_ERRORS` para a pergunta que essa tupla de fato
    responde — "isto é transitório?" — e exige casamento **explícito**. O
    default do `is_recoverable_error` é otimista: erro que não casa com lista
    nenhuma é tratado como recuperável, e foi por aí que a recusa de schema
    ganhou o prefixo "[Falhou após 3 tentativa(s)]" apesar de determinística.
    Aqui o silêncio das duas listas significa "não sei", não "passageiro".

    Serve para não martelar um provider que já está recusando: sob rate limit
    a sonda falha igual à chamada real, e sem esta porta a bisseção abortaria
    a run inteira por uma falha que costuma passar sozinha.
    """
    lowered = message.lower()
    return any(pattern.lower() in lowered for pattern in RECOVERABLE_ERRORS)


def _field_group_key(model_class, name: str) -> str:
    """Chave do grupo de campos que precisam viajar na mesma chamada.

    Dois vínculos são semânticos e não podem ser quebrados por uma divisão:

    - campo e sua justificativa gerada. Separados, o modelo escreveria a
      justificativa numa chamada em que a resposta correspondente não foi
      decidida — justificaria uma resposta que ele não deu;
    - subcampos achatados de um mesmo pai (`pai__sub`), que são uma pergunta
      só, quebrada em colunas por `_flatten_nested_basemodels`.

    A justificativa é reconhecida pelo conjunto que o próprio
    `_extend_model_with_justifications` registrou, não pelo sufixo: um campo
    do coordenador pode terminar em `_justification` sem ser gerado.
    """
    if name in _generated_justification_fields(model_class):
        name = name[: -len(_JUSTIFICATION_FIELD_SUFFIX)]
    return name.split(_NESTED_FLATTEN_SEP, 1)[0]


def _field_groups(model_class) -> list[list[str]]:
    """Campos agrupados por `_field_group_key`, na ordem de declaração."""
    groups: dict[str, list[str]] = {}
    for name in model_class.model_fields:
        groups.setdefault(_field_group_key(model_class, name), []).append(name)
    return list(groups.values())


def _submodel(model_class, names: list[str]):
    """Modelo com o subconjunto de campos, preservando cada `FieldInfo`.

    Devolve o próprio modelo quando o subconjunto é o total: além de evitar
    reconstrução à toa, preserva os atributos que `_expected_llm_fields` e
    `_extract_answers_from_row` leem do modelo completo.
    """
    if len(names) == len(model_class.model_fields):
        return model_class
    from pydantic import create_model

    fields = {
        name: (
            model_class.model_fields[name].annotation,
            model_class.model_fields[name],
        )
        for name in names
    }
    return create_model(f"{model_class.__name__}Chunk", **fields)


def _merge_chunk_frames(frames: list[pd.DataFrame]) -> pd.DataFrame:
    """Funde os frames dos lotes de campos de um mesmo conjunto de documentos.

    Cada lote traz suas colunas de resposta mais as duas de controle. A regra
    de fusão do controle é "erro em qualquer lote marca a linha": sem ela um
    lote que falhou sozinho desapareceria, o documento sairia como resposta
    parcial e o erro do provider nunca chegaria ao usuário.
    """
    if len(frames) == 1:
        return frames[0]
    control = {"_dataframeit_status", "_error_details"}
    normalized = [f.reset_index(drop=True) for f in frames]
    merged = normalized[0].copy()
    for frame in normalized[1:]:
        for column in frame.columns:
            if column not in control and column not in merged.columns:
                merged[column] = frame[column]

    statuses: list[str] = []
    details: list[str | None] = []
    for i in range(len(merged)):
        messages: list[str] = []
        failed = False
        for frame in normalized:
            message = _row_error(frame.iloc[i])
            if message is not None:
                failed = True
                messages.append(message)
        statuses.append("error" if failed else "processed")
        # dict.fromkeys deduplica preservando ordem: quando a recusa atinge
        # todos os lotes, a mesma mensagem chegaria repetida.
        details.append(" | ".join(dict.fromkeys(messages)) or None)
    merged["_dataframeit_status"] = statuses
    merged["_error_details"] = details
    return merged


def _probe_schema(call, model_class, names: list[str]) -> str | None:
    """Roda o modelo contra um texto trivial. A mensagem de erro, ou None.

    É este experimento que responde a pergunta que o texto do erro não
    responde: *o erro depende de qual documento é?* Se o texto trivial também
    falha, o documento não é a variável.
    """
    import pandas as pd

    frame = pd.DataFrame([{"id": _PROBE_DOC_ID, "texto": _PROBE_TEXT}])
    result = call(frame, _submodel(model_class, names))
    if result.empty:
        return None
    return _row_error(result.iloc[0])


class _TransientProbeError(Exception):
    """A sonda esbarrou numa falha passageira, não num veredito sobre o schema.

    Sobe de qualquer nível da bisseção, e não só da primeira pergunta: a
    divisão dispara sondas em sequência logo depois de `parallel_requests`
    chamadas, que é justamente quando um 429 é mais provável. Sem esta
    distinção, um rate limit no meio da recursão faria a bisseção concluir
    "não cabe" sobre um lote que cabe — over-split permanente no caso leve, e
    no caso pior a run abortaria no piso culpando o schema.
    """

    def __init__(self, message: str):
        super().__init__(message)
        self.provider_message = message


def _fit_chunks(probe, groups: list[list[str]], llm_provider, llm_model):
    """Maior subdivisão que o provider aceita, achada por bisseção.

    Sem número mágico: o limite de schema do provider é opaco (medi que não é
    contagem de campos, nem propriedades+valores de enum, nem tamanho em chars
    — cada métrica tem contraexemplo), então ele é descoberto perguntando.
    Schema que já cabe não paga nada, porque a primeira pergunta é o modelo
    inteiro — e é essa mesma pergunta que serve de discriminante entre erro do
    documento e erro de configuração, motivo pelo qual ela não é feita duas
    vezes (ver `_chunks_after_canary_failure`).

    Recursão em profundidade pela esquerda, levantando no primeiro lote de um
    grupo só que ainda falhe: um erro que atinge tudo aborta em ~log2(n)
    sondas, em vez de varrer a árvore inteira martelando um provider que já
    está recusando.
    """
    names = [name for group in groups for name in group]
    message = probe(names)
    if message is None:
        return [names]
    if _is_transient(message):
        raise _TransientProbeError(message)
    if len(groups) == 1:
        # O piso é um GRUPO, não um campo: campo mais a justificativa dele, ou
        # um campo aninhado com todos os subcampos (ver `_field_group_key`).
        #
        # A dica sobre modelo e chave não afirma causa — afirmar "o schema é
        # grande demais" aqui seria mentira sempre que a causa for outra. Ela
        # aponta o que conferir, porque um modelo inexistente ou uma chave
        # inválida (o caso da #691) recusa exatamente assim: tudo, até o
        # menor pedido possível. O erro do provider vem junto e fala por si.
        raise RuntimeError(
            f"O provider recusou toda chamada a '{llm_provider}/{llm_model}', "
            f"inclusive com texto trivial e um único grupo de campos no "
            f"schema, então a run foi abortada sem gravar resposta alguma. "
            f"Confira o nome do modelo e a chave de API. "
            f"Erro do provider: {message}"
        )
    middle = len(groups) // 2
    return _fit_chunks(probe, groups[:middle], llm_provider, llm_model) + _fit_chunks(
        probe, groups[middle:], llm_provider, llm_model
    )


def _chunks_after_canary_failure(
    probe, model_class, llm_provider, llm_model
) -> list[list[str]] | None:
    """Lotes novos quando o canário falhou, ou None para seguir sem dividir.

    Três desfechos. Sonda passa: o erro era daquele documento, a run segue e a
    via estatística julga. Sonda falha com erro transitório: também segue,
    porque abortar por rate limit desperdiça uma run que costuma passar
    depois. Sonda falha de outro jeito: é a configuração, e só aí vale
    dividir.

    Os três saem da mesma bisseção em vez de uma sonda de entrada seguida de
    outra idêntica: a primeira pergunta de `_fit_chunks` já é o modelo
    inteiro, e "cabe inteiro" é o mesmo fato que "o erro era do documento".
    Perguntar de novo era uma chamada paga ao provider em toda decisão de
    divisão.
    """
    try:
        split = _fit_chunks(probe, _field_groups(model_class), llm_provider, llm_model)
    except _TransientProbeError as exc:
        logger.warning(
            "Sonda de schema barrada por erro transitório em %s/%s; a run "
            "segue sem dividir. Erro do provider: %s",
            llm_provider,
            llm_model,
            exc.provider_message,
        )
        return None
    if len(split) == 1:
        return None
    logger.warning(
        "Schema recusado inteiro por %s/%s; dividido em %d lotes de campos.",
        llm_provider,
        llm_model,
        len(split),
    )
    return split


@dataclass(frozen=True)
class _PublishFailure:
    """Uma linha que o banco recusou, com a mensagem que ele devolveu."""

    doc_id: str
    message: str


@dataclass(frozen=True)
class _SaveLoopOutcome:
    """O que o laço de gravação apurou, para as guardas de `run_llm` decidirem.

    Dataclass e não tupla pelo mesmo motivo registrado em `_RunMetadata`: um
    dado novo passa a ser acrescentado num lugar só, em vez de na assinatura
    mais no call site. Aqui pesa também que o mypy ignora este módulo por
    inteiro (`ignore_errors` em pyproject.toml), então o nome do campo é a
    única documentação executável que resta.
    """

    partial_warnings: list[str]
    dfi_error_samples: dict[str, str]
    publish_failures: list[_PublishFailure]


def _dedup_key(message: str) -> str:
    """Resumo estável de mensagem de erro, para agrupar falhas idênticas.

    MD5 aqui é chave compacta de deduplicação, nunca primitiva de segurança.
    Agrupar por prefixo comum, como se fazia antes, fundia falhas distintas.
    Hashear sempre a mensagem crua: incluir o `doc=` na entrada torna cada
    chave única e transforma a deduplicação em no-op.
    """
    return hashlib.md5(
        message.encode("utf-8", errors="replace"), usedforsecurity=False
    ).hexdigest()[:16]


def _describe_postgrest_error(exc: PostgrestAPIError) -> str:
    """Mensagem legível de um APIError, sem o doc_id.

    Não usar `str(exc)`: o construtor da lib guarda o dict do corpo de erro em
    `args` e só depois chama `Exception.__init__(self, str(self))`, quando
    `args[0]` ainda é o dict — a string que sobra é `{'message': ..., 'code':
    ...}`, que iria crua para `llm_runs.error_message` e daí para a tela. E
    `code` nem sempre é SQLSTATE: quando o corpo da resposta não é JSON
    parseável, `generate_default_error_message` põe o status HTTP (int) ali.
    """
    code = str(exc.code) if exc.code is not None else "sem código"
    return f"[{code}] {exc.message or 'sem mensagem'}"


def _format_publish_failures(
    publish_failures: list[_PublishFailure],
    partial_warnings: list[str],
    *,
    consecutive: int | None = None,
) -> str:
    """Mensagem de reprovação por falha de publicação, no formato de seções.

    Todos os `document_id` entram: saber exatamente quais documentos ficaram de
    fora é o que permite decidir a rerodada, e é a informação que não existe em
    nenhum outro lugar depois que o processo morre. As mensagens detalhadas
    param em três, deduplicadas — a quarta cópia da mesma recusa do Postgres não
    acrescenta diagnóstico.

    A cauda de cobertura parcial existe porque `partial_warnings` só alcançam
    `llm_runs.error_message` pelo caminho de sucesso, em _persist_run_completion;
    sem ela, uma run que falhou ao publicar perderia também o diagnóstico do que
    o LLM respondeu mal.
    """
    samples: dict[str, str] = {}
    for failure in publish_failures:
        samples.setdefault(
            _dedup_key(failure.message), f"doc={failure.doc_id}: {failure.message}"
        )
    doc_ids = ", ".join(failure.doc_id for failure in publish_failures)
    # `consecutive` é o tamanho da sequência que disparou o corte, e não o total
    # acumulado no laço: uma falha isolada lá atrás continua em publish_failures
    # depois de o contador ter sido zerado por uma publicação bem-sucedida.
    # Anunciar o total como se fosse sequência infla exatamente o diagnóstico
    # que separa "causa da run" de "azar isolado".
    abertura = (
        f"Publicação interrompida após {consecutive} falhas seguidas"
        if consecutive is not None
        else f"Publicação falhou em {len(publish_failures)} doc(s)"
    )
    sections = [f"{abertura}. Sem resposta gravada: {doc_ids}."]
    if consecutive is not None:
        sections.append(
            f"Total de {len(publish_failures)} falha(s) na run. Falha seguida em "
            "toda linha indica causa da run, não do documento; os documentos "
            "seguintes não chegaram a ser tentados."
        )
    sections.append("Erros do banco: " + " || ".join(list(samples.values())[:3]))
    if partial_warnings:
        sections.append(
            f"Também: {len(partial_warnings)} doc(s) com cobertura parcial "
            f"({' || '.join(partial_warnings[:2])})."
        )
    return " ".join(sections)


def _raise_if_publish_failed(outcome: _SaveLoopOutcome) -> None:
    """Reprova a run quando alguma linha não chegou ao banco.

    Tolerância zero, e deliberadamente no fim: quando este raise sai, as demais
    linhas já estão gravadas, que é justamente o que a resiliência entrega.
    Resposta parcial ao menos ficou registrada; linha que não publicou é dado
    perdido com o custo do LLM já pago.

    Chamada antes de _raise_if_run_compromised porque só uma das duas mensagens
    cabe em llm_runs.error_message, e a daquela afirma que as respostas foram
    gravadas com is_latest=false — o que é falso para linhas que nunca chegaram
    ao banco.
    """
    if not outcome.publish_failures:
        return
    raise RuntimeError(
        _format_publish_failures(outcome.publish_failures, outcome.partial_warnings)
    )


def _raise_if_run_compromised(
    partial_warnings: list[str],
    dfi_error_samples: dict[str, str],
    total_processed: int,
    run_failure_threshold: float,
) -> None:
    if not partial_warnings:
        return
    partial_ratio = len(partial_warnings) / total_processed if total_processed else 0.0
    if partial_ratio < run_failure_threshold:
        return
    error_examples = list(dfi_error_samples.values())[:3]
    sections = [
        f"Run comprometida: {len(partial_warnings)}/{total_processed} "
        f"docs ({int(partial_ratio * 100)}%) com resposta parcial. "
        f"Respostas gravadas com is_latest=false."
    ]
    if error_examples:
        sections.append("Erros do provider: " + " || ".join(error_examples))
    sections.append("Exemplos de cobertura baixa: " + " || ".join(partial_warnings[:3]))
    raise RuntimeError(" ".join(sections))


def init_job(job_id: str, project_id: str, filter_mode: str) -> None:
    """Inicializar estado do job + INSERT em llm_runs.

    Chamado sincronamente pelo endpoint /run antes do background task. Se
    o INSERT falhar (RLS, conexão, payload malformado), a exceção sobe pro
    handler do FastAPI e o usuário vê 500 em vez de uma run fantasma que
    nunca aparece em Execuções.
    """
    sb = get_supabase()
    _jobs[job_id] = {
        "status": "running",
        "phase": "loading",
        "progress": 0,
        "total": 0,
        "errors": [],
        "started_at": time.time(),
        "eta_seconds": None,
        "error_traceback": None,
        "error_type": None,
        "error_line": None,
        "error_column": None,
        "pydantic_code": None,
        # Counters atualizados a cada documento publicado para o frontend
        # mostrar feedback ao vivo de quantos documentos saíram completos /
        # parciais / vazios (ver LlmConfigurePane). Classificação espelha
        # LlmResponseRow.classifyResponse no frontend.
        "processed_complete": 0,
        "processed_partial": 0,
        "processed_empty": 0,
        # Throttle do _persist_run_progress (atualiza a cada 2s).
        "last_progress_persist": 0.0,
    }
    try:
        _persist_run_insert(sb, job_id, project_id, filter_mode)
    except Exception:
        # Mantém _jobs limpo se o INSERT falhar — sem isso, o dict acumula
        # entradas órfãs até o próximo restart do processo (jobs nunca
        # consultados, já que /run retornou 500 ao usuário).
        _jobs.pop(job_id, None)
        raise

    # Acorda o loop de keepalive imediatamente para não esperar o próximo tick
    # de 5 s antes de segurar a Machine acordada no proxy do Fly.
    from services.job_keepalive import notify_job_started

    notify_job_started()


@dataclass(frozen=True)
class _ProcessedLlmRow:
    doc_id: str
    answers: dict
    justifications: dict
    dfi_status: object
    dfi_error: str | None
    answers_pre_prune_keys: list[str]
    active_expected: set[str]
    answered: set[str]
    is_empty: bool
    is_partial: bool
    llm_error_msg: str | None


def _extract_dataframeit_error(row) -> tuple[object, str | None]:
    """O status da linha e a mensagem dela **só quando ela de fato falhou**.

    O dataframeit usa `_error_details` para duas coisas diferentes: em falha
    grava o erro com `_dataframeit_status='error'`, mas em sucesso que passou
    por retry grava `"Sucesso após N retry(s)"` mantendo o status
    `'processed'` (`core.py`, tanto no caminho sequencial quanto no
    paralelo). Quem lê só a mensagem confunde um sucesso com uma recusa de
    schema — no canário, um único retry passaria a disparar a bisseção
    inteira, e em `responses.llm_error` uma resposta saudável sairia marcada
    com erro (issue #698).

    Por isso a mensagem crua não sai daqui: a regra é uma só, e o status é
    quem a decide.
    """
    dfi_status = row.get("_dataframeit_status")
    if dfi_status != "error":
        return dfi_status, None
    dfi_error_raw = row.get("_error_details")
    dfi_error = str(dfi_error_raw) if not _is_missing_scalar(dfi_error_raw) else None
    return dfi_status, dfi_error


def _row_error(row) -> str | None:
    """A mensagem da linha só quando ela falhou (`_extract_dataframeit_error`)."""
    return _extract_dataframeit_error(row)[1]


def _reconstruct_nested_answers(
    answers: dict,
    justifications: dict,
    nested_field_map: dict,
) -> None:
    """Restore the persisted nested shape before evaluating conditions.

    Conditions refer to the parent fields used by the UI and human answers, so
    reconstruction must happen before pruning. Subfield justifications are
    joined into one string to preserve the frontend's Record<string, string>
    contract.
    """
    for original_name, subs in nested_field_map.items():
        sub_dict: dict = {}
        sub_justs: dict = {}
        for flat_name, sub_name in subs:
            if flat_name in answers:
                sub_dict[sub_name] = answers.pop(flat_name)
            if flat_name in justifications:
                sub_justs[sub_name] = justifications.pop(flat_name)
        if sub_dict:
            answers[original_name] = sub_dict
        if sub_justs:
            justifications[original_name] = "\n".join(
                f"{key}: {value}" for key, value in sub_justs.items()
            )


def _prune_inactive_conditionals(
    answers: dict,
    justifications: dict,
    field_conditions: dict,
) -> None:
    """Tira resposta e justificativa das condicionais que a tela esconde."""
    for field_name in hidden_conditionals(answers, field_conditions):
        answers.pop(field_name, None)
        justifications.pop(field_name, None)


def _active_expected_fields(
    expected_llm_fields: set[str],
    field_conditions: dict,
    answers: dict,
) -> set[str]:
    """Exclude inactive conditional fields from the coverage denominator."""
    return {
        name
        for name in expected_llm_fields
        if name not in field_conditions
        or evaluate_condition(field_conditions[name], answers, name)
    }


def _build_processed_llm_row(
    row,
    model_class,
    nested_field_map: dict,
    field_conditions: dict,
    expected_llm_fields: set[str],
    partial_coverage_threshold: float,
) -> _ProcessedLlmRow:
    doc_id = row["id"]
    dfi_status, dfi_error = _extract_dataframeit_error(row)
    answers, justifications = _extract_answers_from_row(row, model_class)
    _reconstruct_nested_answers(answers, justifications, nested_field_map)
    answers_pre_prune_keys = sorted(answers.keys())
    if field_conditions:
        _prune_inactive_conditionals(answers, justifications, field_conditions)
    active_expected = _active_expected_fields(
        expected_llm_fields,
        field_conditions,
        answers,
    )
    answered = set(answers.keys()) & active_expected
    coverage = len(answered) / len(active_expected) if active_expected else 1.0
    is_partial = coverage < partial_coverage_threshold
    is_empty = not _answers_have_content(answers)
    llm_error_msg = _build_llm_error_message(
        dfi_error=dfi_error,
        is_empty=is_empty,
        is_partial=is_partial,
        dfi_status=dfi_status,
        pre_prune_keys=answers_pre_prune_keys,
        post_prune_keys=sorted(answers.keys()),
        answered_count=len(answered),
        active_expected_count=len(active_expected),
    )
    return _ProcessedLlmRow(
        doc_id=doc_id,
        answers=answers,
        justifications=justifications,
        dfi_status=dfi_status,
        dfi_error=dfi_error,
        answers_pre_prune_keys=answers_pre_prune_keys,
        active_expected=active_expected,
        answered=answered,
        is_empty=is_empty,
        is_partial=is_partial,
        llm_error_msg=llm_error_msg,
    )


def _record_processed_row_outcome(
    sb,
    job_id: str,
    jobs_state: dict,
    partial_warnings: list[str],
    dfi_error_samples: dict[str, str],
    processed_row: _ProcessedLlmRow,
) -> None:
    """Update run diagnostics, counters, warnings, and the throttled heartbeat.

    Provider errors are deduplicated by `_dedup_key`, which owns that mechanic
    and the reasoning behind it. Persisting progress here also keeps a live run
    distinguishable from an abandoned one during scale-to-zero.
    """
    # Estes contadores medem o que o LLM processou, não o que chegou ao banco:
    # são incrementados antes da RPC de publicação, e uma linha que falha ao
    # publicar já contou aqui. A ordem é deliberada — testes existentes cruzam
    # processed_* com a contagem de publicações. O `except` genérico de run_llm
    # passa estes counters para _persist_run_error, então os números gravados em
    # llm_runs incluem linhas que nunca foram escritas; é por isso que a
    # contagem de falhas de publicação precisa aparecer na mensagem, ao lado
    # deles, em vez de deixar o leitor inferir a diferença.
    if processed_row.is_empty:
        jobs_state["processed_empty"] += 1
    elif processed_row.is_partial:
        jobs_state["processed_partial"] += 1
    else:
        jobs_state["processed_complete"] += 1

    if processed_row.is_partial or processed_row.is_empty or processed_row.dfi_error:
        logger.warning(
            "LLM row diag doc=%s status=%s error=%s pre_prune=%s post_prune=%s",
            processed_row.doc_id,
            processed_row.dfi_status,
            processed_row.dfi_error,
            processed_row.answers_pre_prune_keys,
            sorted(processed_row.answers.keys()),
        )

    if processed_row.dfi_error:
        key = _dedup_key(processed_row.dfi_error)
        if key not in dfi_error_samples:
            dfi_error_samples[key] = (
                f"doc={processed_row.doc_id}: {processed_row.dfi_error}"
            )

    if processed_row.is_partial:
        missing = sorted(processed_row.active_expected - processed_row.answered)
        suffix = "..." if len(missing) > 8 else ""
        warning_msg = (
            f"doc={processed_row.doc_id}: cobertura baixa "
            f"({len(processed_row.answered)}/{len(processed_row.active_expected)}); "
            f"faltaram: {missing[:8]}{suffix}"
        )
        partial_warnings.append(warning_msg)
        jobs_state.setdefault("warnings", []).append(warning_msg)

    _persist_run_progress_throttled(sb, job_id, jobs_state)


def _persist_run_progress_throttled(sb, job_id: str, jobs_state: dict) -> None:
    """`_persist_run_progress`, no máximo uma vez a cada 2 s.

    Um lugar só para o throttle porque dois caminhos renovam o heartbeat: a
    publicação de cada linha e o callback da via de lotes de campos, que não
    publica. Com o intervalo repetido nos dois, um ajuste num deixaria o outro
    martelando `llm_runs` ou deixando o heartbeat envelhecer.
    """
    now_ts = time.time()
    if now_ts - jobs_state["last_progress_persist"] >= 2.0:
        _persist_run_progress(sb, job_id, jobs_state)
        # Conta a tentativa, e não só a que saiu: com o banco fora, cada linha
        # pagaria uma ida e volta condenada.
        jobs_state["last_progress_persist"] = now_ts


def _persist_run_progress_now(sb, job_id: str, jobs_state: dict) -> None:
    """`_persist_run_progress` sem esperar o throttle, acertando o relógio dele.

    Para a mudança de fase, que não pode esperar 2 s. Sem acertar o relógio, a
    linha seguinte regravava o mesmo progresso logo depois. A gravação que
    falha não o acerta: a linha seguinte tenta de novo, pelo throttle.
    """
    if _persist_run_progress(sb, job_id, jobs_state):
        jobs_state["last_progress_persist"] = time.time()


class _RowPublisher:
    """Publica as respostas da run em `responses`, uma linha de cada vez.

    Dono do estado que atravessa as linhas: avisos de cobertura, amostras de
    erro do provider, falhas de publicação e o contador de falhas seguidas.
    É objeto, e não laço, porque as linhas chegam por dois caminhos: o
    callback `on_row_done` do dataframeit, que entrega cada documento assim
    que ele volta do provider, e o frame inteiro, no canário e na via de lotes
    de campos (ver `_run_dataframeit_and_publish`). Os dois passam por
    `publish`, então a regra de publicação continua sendo uma só.

    O callback roda na thread do worker da biblioteca, várias ao mesmo tempo,
    e por isso o estado e a RPC ficam sob `lock`. Serializar não custa vazão:
    publicar leva milissegundos, e cada documento leva dezenas de segundos no
    provider. RLock, e não Lock, porque o handler do callback segura o lock em
    volta do progresso e da publicação juntos, para que o heartbeat persistido
    dentro de `publish` já inclua a linha que acabou de chegar. Nada aqui supõe
    que o callback venha de outra thread. Com `parallel_requests` <= 1 a
    biblioteca usa o caminho sequencial e todo callback sai da própria thread
    que chamou o dataframeit; no paralelo isso também acontece quando o worker
    morre antes de gravar a linha. Essa thread não segura o lock enquanto
    espera o dataframeit, então o RLock não chega a ser disputado por ela.
    """

    def __init__(
        self,
        sb,
        job_id: str,
        jobs_state: dict,
        prepared_model: _PreparedLlmModel,
        partial_coverage_threshold: float,
        run: _RunMetadata,
    ):
        self._sb = sb
        self._job_id = job_id
        self._jobs_state = jobs_state
        self._prepared_model = prepared_model
        self._partial_coverage_threshold = partial_coverage_threshold
        self._run = run
        self._expected_llm_fields = _expected_llm_fields(prepared_model.model_class)
        self._partial_warnings: list[str] = []
        self._dfi_error_samples: dict[str, str] = {}
        self._publish_failures: list[_PublishFailure] = []
        self._consecutive_failures = 0
        self.lock = threading.RLock()
        self.fatal: Exception | None = None

    def publish(self, row) -> None:
        """Transforma uma linha do dataframeit na resposta canônica e a publica.

        `row` tem o formato de uma linha do frame que o dataframeit devolve
        (Series do frame ou o dict de `_row_from_result`). Levanta no que
        invalida a run inteira; falha de uma linha só fica em
        `_publish_failures` e a run segue.
        """
        with self.lock:
            processed_row = _build_processed_llm_row(
                row,
                self._prepared_model.model_class,
                self._prepared_model.nested_field_map,
                self._prepared_model.field_conditions,
                self._expected_llm_fields,
                self._partial_coverage_threshold,
            )
            _record_processed_row_outcome(
                self._sb,
                self._job_id,
                self._jobs_state,
                self._partial_warnings,
                self._dfi_error_samples,
                processed_row,
            )
            response = _build_llm_response_row(
                run=self._run,
                doc_id=processed_row.doc_id,
                answers=processed_row.answers,
                justifications=processed_row.justifications,
                is_partial=processed_row.is_partial,
                job_id=self._job_id,
                llm_error_msg=processed_row.llm_error_msg,
            )
            self._send(processed_row.doc_id, response)

    def publish_guarded(self, build_row: Callable[[], dict]) -> None:
        """Forma de `publish` para o callback do dataframeit.

        A biblioteca transforma exceção do callback em `warnings.warn` e segue
        a rodada, então levantar daqui não abortaria nada: as linhas seguintes
        continuariam publicando depois de a rodada deixar de ser a corrente, ou
        martelando um banco que já recusou cinco seguidas. Em vez disso, a
        primeira exceção fica em `fatal`, toda linha seguinte é descartada sem
        tentativa, e quem chamou o dataframeit a relança assim que a chamada
        retorna. O custo aceito é que a biblioteca termina os documentos que já
        estavam na fila, e esse LLM é pago sem resposta gravada: o contrato de
        `on_row_done` não oferece como pará-la.

        `build_row` roda dentro da guarda, e não antes dela, para que defeito
        nosso ao montar a linha também aborte a run, em vez de virar um aviso
        da biblioteca que ninguém lê.
        """
        with self.lock:
            if self.fatal is not None:
                return
            try:
                self.publish(build_row())
            except Exception as exc:
                self.fatal = exc

    def outcome(self) -> _SaveLoopOutcome:
        with self.lock:
            return _SaveLoopOutcome(
                list(self._partial_warnings),
                dict(self._dfi_error_samples),
                list(self._publish_failures),
            )

    def _send(self, doc_id: str, response: dict) -> None:
        # O `try` cobre só a RPC. A montagem da resposta em `publish` é pura
        # sobre a linha, e exceção nela é bug nosso, que deve continuar
        # abortando; envolver tudo transformaria defeito de código em "falha de
        # linha" silenciosa.
        try:
            self._sb.rpc(
                "publish_latest_llm_response", {"p_response": response}
            ).execute()
            self._consecutive_failures = 0
        except PostgrestAPIError as exc:
            # Régua por exclusão, e não allowlist de SQLSTATE toleráveis:
            # quando o corpo da resposta não é JSON parseável, o postgrest
            # preenche `code` com o status HTTP, e uma allowlist engoliria isso
            # como se fosse erro do banco. Um APIError com qualquer outro code é
            # o banco recusando esta linha.
            #
            # Isto INVERTE a convenção do outro ponto do repo que discrimina
            # erro do Postgres: `persistResponse`, em src/actions/responses.ts,
            # confere o nome do índice antes de classificar um 23505, porque lá
            # o objetivo é reconhecer UM conflito esperado e tratar o resto como
            # erro. Aqui o objetivo é o oposto — sobreviver ao que for recusa
            # daquela linha e reservar o abort para o que invalida a run —, e
            # por isso a enumeração fica do lado que aborta. A consequência
            # aceita: um 23505 em responses_one_latest_llm_per_document, que
            # pode indicar duas runs concorrentes sobre o mesmo projeto, conta
            # como falha de linha e não interrompe. O corte por falhas
            # consecutivas é o que limita o estrago nesse caso.
            #
            # O que não é APIError sobe intacto, httpx.ReadTimeout inclusive e
            # de propósito: timeout não distingue "não gravou" de "gravou e a
            # resposta se perdeu", e tratá-lo como falha de linha registraria
            # como perdida uma linha publicada.
            #
            # O `str()` abaixo é defesa explícita, não correção: nenhum int
            # iguala uma str em Python, então a comparação já recusaria o 502
            # sem ele, e nenhum teste consegue distinguir as duas formas. Quem
            # de fato precisa normalizar `code` é _describe_postgrest_error.
            if str(exc.code or "") == _ROUND_CHANGED_SQLSTATE:
                # A rodada deixou de ser a corrente: o defeito é da run, não da
                # linha, e nada do que vier depois pode ser gravado. Envelopado
                # em RuntimeError porque str(APIError) é o dict cru e cairia
                # assim em llm_runs.error_message.
                raise RuntimeError(
                    "A rodada do projeto deixou de ser a corrente durante a "
                    f"publicação (SQLSTATE {_ROUND_CHANGED_SQLSTATE}). As "
                    "respostas restantes não foram gravadas."
                ) from exc
            message = _describe_postgrest_error(exc)
            logger.warning(
                "publish falhou doc=%s: %s",
                doc_id,
                message,
                exc_info=True,
            )
            self._publish_failures.append(_PublishFailure(doc_id, message))
            self._consecutive_failures += 1
            if self._consecutive_failures >= _MAX_CONSECUTIVE_PUBLISH_FAILURES:
                raise RuntimeError(
                    _format_publish_failures(
                        self._publish_failures,
                        self._partial_warnings,
                        consecutive=self._consecutive_failures,
                    )
                ) from exc


def _process_and_save_rows(publisher: _RowPublisher, result_df: pd.DataFrame) -> None:
    """Publica cada linha de um frame já completo, em ordem.

    É o caminho do canário e da via de lotes de campos; a chamada única usa o
    callback (ver `_stream_remaining_rows`). Exceção sobe na hora, então a
    primeira falha que invalida a run interrompe o laço sem tentar as linhas
    seguintes.
    """
    for _, row in result_df.iterrows():
        publisher.publish(row)


def _row_from_result(result, doc_id: str) -> dict:
    """A linha que o callback descreve, no formato do frame do dataframeit.

    `_build_processed_llm_row` lê o frame que o dataframeit devolve: `id`, as
    colunas do modelo e as duas de controle. O `RowResult` do callback traz os
    mesmos fatos com outros nomes, e é aqui, num lugar só, que eles voltam aos
    nomes do frame. O status sai de `success`, e não da presença de `error`,
    porque a coluna de erro também guarda o "Sucesso após N retry(s)" de uma
    linha que deu certo (ver `_row_error`). Em erro `values` vem vazio, e o
    campo ausente cai no mesmo `row.get(...) is None` que o None do frame.
    """
    return {
        "id": doc_id,
        **result.values,
        "_dataframeit_status": "processed" if result.success else "error",
        "_error_details": result.error,
    }


class _StreamingProgress:
    """Progresso e ETA dos documentos depois do canário, avançados a cada linha
    que o callback entrega.

    `calls_per_doc` é o número de chamadas que cada documento atravessa: 1 na
    chamada única, o número de lotes na via de lotes de campos. Ali o
    documento só está completo quando o último lote dele volta, então o
    progresso conta as linhas entregues somando todos os lotes e divide pelo
    número de lotes. A divisão inteira mantém o progresso monótono, nunca
    adianta documento que ainda tem lote por vir, e termina exatamente em
    `docs` quando todas as linhas de todos os lotes chegaram.

    ETA = latência média observada por linha ÷ parallel_requests × linhas
    restantes: com a fila contínua há parallel_requests linhas em voo o tempo
    todo, então a vazão é esse quociente. Na via de lotes as chamadas por lote
    rodam uma depois da outra, e as linhas restantes incluem as dos lotes que
    ainda não começaram, por isso a mesma conta vale. A latência vem do
    `elapsed_seconds` de cada linha, e não do relógio da run, que inclui o
    canário e a rampa inicial dos workers. Sem lock próprio: quem chama segura
    o lock do publicador (`_RowPublisher.lock`).
    """

    def __init__(
        self,
        jobs_state: dict,
        *,
        docs: int,
        parallel_requests: int,
        calls_per_doc: int = 1,
    ):
        self._jobs_state = jobs_state
        # O progresso de partida é o do canário, já publicado. Guardado aqui,
        # e não relido a cada linha, porque com `calls_per_doc` > 1 o valor
        # escrito é derivado do total de linhas, não um incremento.
        self._base = jobs_state["progress"]
        self._calls_per_doc = calls_per_doc
        self._total_rows = docs * calls_per_doc
        self._parallel_requests = max(1, parallel_requests)
        self._rows = 0
        self._latency_sum = 0.0

    def advance(self, elapsed_seconds: float) -> None:
        self._rows += 1
        self._latency_sum += elapsed_seconds
        self._jobs_state["progress"] = self._base + self._rows // self._calls_per_doc
        mean_latency = self._latency_sum / self._rows
        self._jobs_state["eta_seconds"] = round(
            mean_latency / self._parallel_requests * (self._total_rows - self._rows),
            1,
        )


def _stream_remaining_rows(
    call,
    frame: pd.DataFrame,
    model,
    publisher: _RowPublisher,
    jobs_state: dict,
    parallel_requests: int,
) -> None:
    """Uma chamada só para os documentos depois do canário, publicando cada um
    assim que volta.

    Antes eram lotes de `parallel_requests` em série: cada lote só fechava
    quando o documento mais lento voltava, os workers ficavam parados nesse
    intervalo e nada chegava a `responses` antes do último lote. Com a fila
    contínua da biblioteca e o callback, o worker é reposto assim que um
    documento termina, e o documento fica visível na hora.

    As linhas que o frame devolvido trouxer sem ter passado pelo callback são
    publicadas dele, com aviso no log. O contrato promete o callback em toda
    linha; a rede existe porque o custo de errar aqui é resposta perdida com o
    LLM já pago, e conferir custa uma comparação de conjuntos.
    """
    doc_ids = dict(zip(frame.index, frame["id"], strict=True))
    progress = _StreamingProgress(
        jobs_state, docs=len(frame), parallel_requests=parallel_requests
    )
    delivered: set[str] = set()

    def build_row(result) -> dict:
        doc_id = doc_ids[result.index]
        delivered.add(doc_id)
        progress.advance(result.elapsed_seconds)
        return _row_from_result(result, doc_id)

    def on_row_done(result) -> None:
        publisher.publish_guarded(lambda: build_row(result))

    try:
        result_frame = call(frame, model, on_row_done=on_row_done)
    except Exception as exc:
        # O `fatal` é a causa: depois dele toda linha foi descartada, e o que a
        # biblioteca levantar em seguida é efeito ou ruído. Deixar a exceção
        # dela subir apagaria de `llm_runs.error_message` o motivo real (a
        # rodada que mudou, as cinco falhas seguidas de publicação).
        if publisher.fatal is not None:
            raise publisher.fatal from exc
        raise
    if publisher.fatal is not None:
        raise publisher.fatal
    missing = result_frame[~result_frame["id"].isin(delivered)]
    if not missing.empty:
        logger.warning(
            "dataframeit devolveu %d linha(s) sem chamar on_row_done; "
            "publicadas a partir do frame.",
            len(missing),
        )
        jobs_state["progress"] += len(missing)
        _process_and_save_rows(publisher, missing)


def _run_dataframeit_and_publish(
    *,
    sb,
    job_id: str,
    jobs_state: dict,
    docs: list[dict],
    model_class,
    prompt_template: str,
    llm_provider: str,
    llm_model: str,
    config: _DataframeitRunConfig,
    publisher: _RowPublisher,
) -> None:
    import pandas as pd
    from dataframeit import dataframeit

    df = pd.DataFrame([{"id": d["id"], "texto": d["text"]} for d in docs])

    jobs_state["phase"] = "processing"
    # Já aqui, e não só na primeira linha processada: o canário pode levar
    # minutos, e até ele voltar a linha diria `loading`.
    _persist_run_progress_now(sb, job_id, jobs_state)

    def _call(frame: pd.DataFrame, model, on_row_done=None):
        return dataframeit(
            # Cópia, e não o frame recebido: o dataframeit escreve as colunas
            # do modelo e as de controle **no objeto do chamador** (`to_pandas`
            # devolve o mesmo DataFrame e `_setup_columns` é in-place) e, num
            # frame que já as tenha, desiste em silêncio — avisa "Colunas [...]
            # já existem" e devolve sem chamar o provider. Chamar duas vezes
            # sobre o mesmo frame é justamente o que o refazer do canário
            # abaixo faz. Copiar aqui torna esse estado inconstruível, em vez
            # de obrigar cada chamador a lembrar da regra. A cópia preserva os
            # rótulos do índice, que é o que `RowResult.index` devolve.
            frame.copy(),
            model,
            prompt_template,
            text_column="texto",
            provider=llm_provider,
            model=llm_model,
            parallel_requests=config.parallel_requests,
            rate_limit_delay=config.rate_limit_delay,
            model_kwargs=config.model_kwargs if config.model_kwargs else None,
            resume=False,
            on_row_done=on_row_done,
            **config.dfi_kwargs,
        )

    def _call_chunks(
        frame: pd.DataFrame, chunks: list[list[str]], on_row_done=None
    ) -> pd.DataFrame:
        return _merge_chunk_frames(
            [
                _call(frame, _submodel(model_class, names), on_row_done=on_row_done)
                for names in chunks
            ]
        )

    def _probe(names: list[str]) -> str | None:
        return _probe_schema(_call, model_class, names)

    # O primeiro documento vai sozinho, como canário. O dataframeit não propaga
    # erro do provider: ele grava o erro na célula e devolve o frame
    # normalmente, então um modelo inexistente ou uma chave inválida só
    # apareceria em _raise_if_run_compromised — depois de gastar uma chamada por
    # documento e de publicar uma resposta vazia para cada um. Com o canário o
    # pior caso é uma chamada e nenhuma escrita.
    canary = df.iloc[0:1]
    rest = df.iloc[1:]
    chunks: list[list[str]] = [list(model_class.model_fields)]
    canary_result = _call_chunks(canary, chunks)
    if _canary_provider_error(canary_result):
        split = _chunks_after_canary_failure(
            _probe, model_class, llm_provider, llm_model
        )
        if split is not None:
            chunks = split
            # Refaz o canário para que a run comece com o resultado bom.
            # Depende de `_call` copiar o frame: sem isso a chamada aqui
            # reencontraria as colunas que a primeira gravou em `canary`,
            # devolveria o frame da falha sem chamar o provider, e este
            # documento sairia vazio — abaixo do run_failure_threshold e,
            # portanto, sem nem reprovar a run.
            canary_result = _call_chunks(canary, chunks)

    # A afirmação "nenhuma resposta foi gravada" nas mensagens de abort do
    # canário depende de a decisão acima vir antes desta publicação: é ela a
    # primeira escrita em `responses` da run.
    jobs_state["progress"] = len(canary_result)
    _process_and_save_rows(publisher, canary_result)
    if rest.empty:
        return
    if len(chunks) == 1:
        _stream_remaining_rows(
            _call,
            rest,
            _submodel(model_class, chunks[0]),
            publisher,
            jobs_state,
            config.parallel_requests,
        )
    else:
        # Via rara, depois de o canário ter sido recusado por schema e o modelo
        # partido em lotes de campos. Cada chamada por lote devolve, para cada
        # documento, só as colunas daquele lote, e a linha só fica completa na
        # fusão (`_merge_chunk_frames`). Publicar pelo callback gravaria
        # resposta parcial a cada lote; a linha só estaria inteira no último, e
        # esperar o último é esperar o fim. Por isso esta via mantém o
        # comportamento anterior à fila contínua: chamadas por lote sobre o
        # frame inteiro, fusão e publicação no fim, com a fase 'saving'
        # anunciando na tela a espera pela gravação.
        #
        # O callback existe aqui só para o heartbeat e o progresso, e não
        # publica nada. Sem ele, entre o canário e o fim da última chamada
        # por lote nada renovava `heartbeat_at`: numa run de centenas de
        # documentos cada chamada por lote leva dezenas de minutos, mais que
        # o corte de `mark_stale_runs_as_error`, e a run viva seria marcada
        # como abandonada, liberando uma segunda run concorrente.
        progress = _StreamingProgress(
            jobs_state,
            docs=len(rest),
            parallel_requests=config.parallel_requests,
            calls_per_doc=len(chunks),
        )

        def on_chunk_row_done(result) -> None:
            with publisher.lock:
                progress.advance(result.elapsed_seconds)
                _persist_run_progress_throttled(sb, job_id, jobs_state)

        result = _call_chunks(rest, chunks, on_row_done=on_chunk_row_done)
        # Atribuição, e não incremento: o callback já avançou o progresso, e
        # isto só fecha a conta se a biblioteca tiver deixado de chamá-lo em
        # alguma linha.
        jobs_state["progress"] = len(canary_result) + len(result)
        jobs_state.update(phase="saving", eta_seconds=None)
        _persist_run_progress_now(sb, job_id, jobs_state)
        _process_and_save_rows(publisher, result)


def _require_llm_target(project: dict) -> tuple[str, str]:
    """Provider e modelo do projeto, ou erro que nomeia a coluna vazia (#827).

    Sem fallback para um modelo default: o registro de modelos vive no frontend
    (`model-registry.ts`), e uma cópia dele aqui divergiria.
    """
    for column, label in (("llm_provider", "provedor"), ("llm_model", "modelo")):
        if not project.get(column):
            raise ValueError(
                f"O projeto está sem {label} de LLM (coluna `{column}` vazia). "
                "Escolha provedor e modelo em LLM > Configurar e salve antes "
                "de rodar."
            )
    return project["llm_provider"], project["llm_model"]


def run_llm(
    job_id: str,
    project_id: str,
    document_ids: list[str] | None = None,
    filter_mode: str = "all",
    max_response_count: int | None = None,
    sample_size: int | None = None,
):
    """Run dataframeit on all (or filtered) documents.

    Pré-condição: init_job(job_id, project_id, filter_mode) já foi chamado
    pelo handler do /run. Aqui já assumimos _jobs[job_id] populado e
    llm_runs row existente.

    Síncrona de propósito. O corpo inteiro bloqueia (supabase-py, dataframeit,
    a espera pelo provider), e com `async def` o Starlette a executava dentro
    do event loop: durante a rodada o backend parava de responder a qualquer
    request, o health check do Fly inclusive, que caía em `critical`. Como
    função síncrona, `BackgroundTasks` a manda para o threadpool
    (`starlette.background.BackgroundTask` chama `run_in_threadpool` quando a
    função não é corrotina) e o loop fica livre para o resto.
    """
    sb = get_supabase()

    try:
        # Load project (only needed columns)
        project = (
            sb.table("projects")
            .select(
                "pydantic_code, prompt_template, llm_provider, llm_model, llm_kwargs, description, pydantic_fields, schema_version_major, schema_version_minor, schema_version_patch, current_round_id"
            )
            .eq("id", project_id)
            .single()
            .execute()
            .data
        )
        llm_provider, llm_model = _require_llm_target(project)
        pydantic_code = project["pydantic_code"]
        # Versão semver corrente do projeto, gravada em cada resposta para que a
        # aba Comparar consiga separar rodadas por versão (ver B1 do PR de
        # mistura de versões). Fallbacks espelham o caminho humano em
        # frontend/src/actions/responses.ts. As colunas em `projects` são
        # NOT NULL DEFAULT (migration 20260420000000), então os `or`/default
        # abaixo são apenas defensivos.
        schema_version_major = project.get("schema_version_major") or 0
        schema_version_minor = (
            project.get("schema_version_minor")
            if project.get("schema_version_minor") is not None
            else 1
        )
        schema_version_patch = project.get("schema_version_patch") or 0
        prompt_template = _build_prompt(
            project.get("description"),
            project["prompt_template"],
        )
        llm_kwargs = project["llm_kwargs"] or {}
        pydantic_hash = _pydantic_code_hash(pydantic_code)

        # Build per-field hash snapshot for staleness detection. Continua vindo
        # de `pydantic_fields`, e não do código compilado (#747): quem lê o
        # snapshot (Comparação, `response_answers_current_question`) o compara
        # com o `hash` gravado nesse JSON, e o código já salvo ainda não
        # reproduz esse valor em todo campo — as respostas padronizadas de
        # campo de texto entram no hash e só vão no código a partir do save
        # seguinte de cada projeto.
        answer_field_hashes = {
            f["name"]: f.get("hash") for f in (project.get("pydantic_fields") or [])
        }

        docs = _load_documents_for_run(
            sb,
            project_id,
            document_ids,
            filter_mode,
            max_response_count,
            sample_size,
            sample_seed=job_id,
        )

        _jobs[job_id]["total"] = len(docs)
        _jobs[job_id]["pydantic_code"] = pydantic_code
        _persist_run_snapshot(sb, job_id, project, len(docs))

        if not docs:
            _jobs[job_id]["status"] = "completed"
            _persist_run_completion(sb, job_id, 0, 0)
            return

        # Chave ausente conta como ligada, porque é isso que o DEFAULT da coluna
        # projects.llm_kwargs, a higienização de saveLlmConfig e o Switch da tela
        # dizem. Com False aqui, um projeto que nunca foi salvo depois da
        # mudança de default mostraria justificativas ligadas e rodaria sem elas.
        include_justifications = bool(llm_kwargs.pop("include_justifications", True))
        prepared_model = _prepare_llm_model(
            pydantic_code,
            include_justifications,
        )
        run_config = _normalize_llm_kwargs(llm_kwargs)
        run_metadata = _RunMetadata(
            project_id=project_id,
            round_id=project["current_round_id"],
            llm_provider=llm_provider,
            llm_model=llm_model,
            pydantic_hash=pydantic_hash,
            answer_field_hashes=answer_field_hashes,
            schema_version_major=schema_version_major,
            schema_version_minor=schema_version_minor,
            schema_version_patch=schema_version_patch,
        )
        publisher = _RowPublisher(
            sb,
            job_id,
            _jobs[job_id],
            prepared_model,
            run_config.partial_coverage_threshold,
            run_metadata,
        )
        _run_dataframeit_and_publish(
            sb=sb,
            job_id=job_id,
            jobs_state=_jobs[job_id],
            docs=docs,
            model_class=prepared_model.model_class,
            prompt_template=prompt_template,
            llm_provider=llm_provider,
            llm_model=llm_model,
            config=run_config,
            publisher=publisher,
        )
        outcome = publisher.outcome()
        wake_auto_review_reconciliation_sync()

        _persist_project_pydantic_hash(sb, project_id, pydantic_hash)

        _raise_if_publish_failed(outcome)
        _raise_if_run_compromised(
            outcome.partial_warnings,
            outcome.dfi_error_samples,
            len(docs),
            run_config.run_failure_threshold,
        )

        _jobs[job_id].update(status="completed", phase="completed", eta_seconds=0)
        _persist_run_completion(
            sb,
            job_id,
            _jobs[job_id]["progress"],
            _jobs[job_id]["total"],
            warnings=outcome.partial_warnings or None,
            counters=_jobs[job_id],
        )

    except Exception as e:
        tb = traceback.format_exc()
        # Passa counters do _jobs para fechar snapshot consistente em llm_runs
        # mesmo quando a run falha mid-loop. Sem isso, o último _persist_run_progress
        # poderia ter ficado até 2s atrás.
        counters = _jobs.get(job_id) or {}
        line, col = _persist_run_error(sb, job_id, e, tb, counters=counters)
        _jobs[job_id]["status"] = "error"
        _jobs[job_id]["phase"] = "error"
        _jobs[job_id]["errors"].append(str(e))
        _jobs[job_id]["error_type"] = type(e).__name__
        _jobs[job_id]["error_traceback"] = tb
        _jobs[job_id]["error_line"] = line
        _jobs[job_id]["error_column"] = col
        logger.exception("LLM run %s failed", job_id)


def run_llm_fields(
    job_id: str,
    project_id: str,
    field_names: list[str],
    document_ids: list[str] | None = None,
):
    """Re-run LLM only for specific fields.

    Síncrona pelo mesmo motivo de `run_llm`: é ela que `BackgroundTasks`
    recebe na rota /run-field.
    """
    run_llm(job_id, project_id, document_ids)
