"""CLI local de LLM: argumentos, fluxo da execução e códigos de saída."""

from __future__ import annotations

import logging

import pytest

import cli
from services import llm_runner

PROJECT = "11111111-1111-1111-1111-111111111111"
DOC_A = "22222222-2222-2222-2222-222222222222"
DOC_B = "33333333-3333-3333-3333-333333333333"


class _Calls:
    def __init__(self) -> None:
        self.stale: list[str] = []
        self.init: list[tuple] = []
        self.run: list[tuple] = []
        self.errors: list[tuple] = []
        self.wakes = 0
        self.alive = 0


@pytest.fixture
def calls(monkeypatch) -> _Calls:
    recorded = _Calls()
    monkeypatch.setattr(cli, "get_supabase", lambda: "sb")
    # Os handlers de sinal do `run` não podem vazar para o processo do pytest.
    monkeypatch.setattr(cli.signal, "signal", lambda *args: None)
    monkeypatch.setattr(cli, "_running_run_count", lambda sb, project: recorded.alive)

    def wake(*args, **kwargs):
        recorded.wakes += 1
        return True

    monkeypatch.setattr(cli, "wake_auto_review_reconciliation", wake)

    def mark_stale(sb, project_id):
        recorded.stale.append(project_id)
        return 0

    def init_job(job_id, project_id, filter_mode):
        recorded.init.append((project_id, filter_mode))
        llm_runner._jobs[job_id] = {
            "status": "running",
            "phase": "loading",
            "progress": 0,
            "total": 0,
            "errors": [],
            "processed_complete": 0,
            "processed_partial": 0,
            "processed_empty": 0,
        }

    def persist_error(sb, job_id, exc, tb, counters=None, *, only_if_running=False):
        recorded.errors.append((job_id, str(exc), only_if_running))
        return None, None

    monkeypatch.setattr(llm_runner, "mark_stale_runs_as_error", mark_stale)
    monkeypatch.setattr(llm_runner, "init_job", init_job)
    monkeypatch.setattr(llm_runner, "_persist_run_error", persist_error)
    return recorded


def _fake_run(calls: _Calls, monkeypatch, *, status="completed", raises=None):
    def run_llm(job_id, *args):
        calls.run.append(args)
        if raises is not None:
            raise raises
        llm_runner._jobs[job_id].update(
            status=status,
            progress=2,
            total=2,
            processed_complete=2,
            errors=["deu errado"] if status == "error" else [],
        )

    monkeypatch.setattr(llm_runner, "run_llm", run_llm)


def test_run_limpa_orfas_cria_job_e_roda_com_os_argumentos(calls, monkeypatch, capsys):
    _fake_run(calls, monkeypatch)

    code = cli.main(
        [
            "run",
            "--project",
            PROJECT,
            "--filter-mode",
            "random_sample",
            "--sample-size",
            "5",
            "--documents",
            DOC_A,
            DOC_B,
            DOC_A,
        ]
    )

    assert code == 0
    assert calls.stale == [PROJECT]
    assert calls.init == [(PROJECT, "random_sample")]
    assert calls.run == [(PROJECT, [DOC_A, DOC_B], "random_sample", None, 5)]
    assert "completed: 2/2 documentos" in capsys.readouterr().out


def test_run_sem_documentos_passa_none(calls, monkeypatch):
    _fake_run(calls, monkeypatch)

    assert cli.main(["run", "--project", PROJECT]) == 0
    assert calls.run == [(PROJECT, None, "all", None, None)]


def test_run_com_erro_sai_com_1_e_mostra_a_mensagem(calls, monkeypatch, capsys):
    _fake_run(calls, monkeypatch, status="error")

    assert cli.main(["run", "--project", PROJECT]) == 1
    assert "deu errado" in capsys.readouterr().err


def test_ctrl_c_fecha_a_run_como_erro_e_drena_a_fila(calls, monkeypatch):
    _fake_run(calls, monkeypatch, raises=KeyboardInterrupt())

    assert cli.main(["run", "--project", PROJECT]) == 130
    assert len(calls.errors) == 1
    assert calls.errors[0][1] == "Execução interrompida no CLI."
    assert calls.wakes == 1


def test_interrupcao_so_fecha_run_ainda_aberta_no_banco(calls, monkeypatch):
    # O guarda é o filtro no banco, e não o estado em memória: a interrupção
    # pode chegar entre o `_jobs` dizer "completed" e o UPDATE de conclusão.
    _fake_run(calls, monkeypatch, raises=KeyboardInterrupt())

    cli.main(["run", "--project", PROJECT])

    assert calls.errors[0][2] is True


@pytest.mark.parametrize(("status", "code"), [("completed", 0), ("error", 1)])
def test_drena_a_fila_uma_vez_ao_fim_qualquer_que_seja_o_status(
    calls, monkeypatch, status, code
):
    _fake_run(calls, monkeypatch, status=status)

    assert cli.main(["run", "--project", PROJECT]) == code
    assert calls.wakes == 1


def test_instala_sigterm_e_sighup_como_interrupcao(calls, monkeypatch):
    _fake_run(calls, monkeypatch)
    installed = []
    monkeypatch.setattr(
        cli.signal, "signal", lambda sig, handler: installed.append((sig, handler))
    )

    cli.main(["run", "--project", PROJECT])

    assert (cli.signal.SIGTERM, cli.signal.default_int_handler) in installed
    assert (cli.signal.SIGHUP, cli.signal.default_int_handler) in installed


def test_running_run_count_conta_runs_running_do_projeto():
    class _Query:
        def __init__(self):
            self.calls = []

        def select(self, *args, **kwargs):
            self.calls.append(("select", args, kwargs))
            return self

        def eq(self, column, value):
            self.calls.append(("eq", column, value))
            return self

        def execute(self):
            return type("Result", (), {"count": 2})()

    query = _Query()
    sb = type("Sb", (), {"table": lambda self, name: query})()

    assert cli._running_run_count(sb, PROJECT) == 2
    assert ("eq", "project_id", PROJECT) in query.calls
    assert ("eq", "status", "running") in query.calls


def test_recusa_com_outra_execucao_viva_no_projeto(calls, monkeypatch, capsys):
    _fake_run(calls, monkeypatch)
    calls.alive = 1

    assert cli.main(["run", "--project", PROJECT]) == 1
    assert calls.init == [] and calls.run == []
    assert "--force" in capsys.readouterr().err


def test_force_roda_mesmo_com_outra_execucao_viva(calls, monkeypatch):
    _fake_run(calls, monkeypatch)
    calls.alive = 1

    assert cli.main(["run", "--project", PROJECT, "--force"]) == 0
    assert len(calls.run) == 1


@pytest.mark.parametrize(
    "argv",
    [
        ["run", "--project", "nao-e-uuid"],
        ["run", "--project", PROJECT, "--filter-mode", "random_sample"],
        ["run", "--project", PROJECT, "--filter-mode", "max_responses"],
        ["run", "--project", PROJECT, "--sample-size", "0"],
        ["run", "--project", PROJECT, "--max-response-count", "-1"],
        ["run", "--project", PROJECT, "--documents", "nao-e-uuid"],
    ],
)
def test_argumentos_invalidos_saem_antes_de_tocar_o_banco(calls, argv):
    with pytest.raises(SystemExit) as exit_info:
        cli.main(argv)
    assert exit_info.value.code == 2
    assert calls.stale == [] and calls.init == []


def test_prompt_imprime_o_prompt_final_do_projeto(monkeypatch, capsys):
    project = {"description": "Estudo sobre liminares.", "prompt_template": "Foque."}

    class _Query:
        def __getattr__(self, name):
            return lambda *args, **kwargs: self

        def execute(self):
            return type("Result", (), {"data": project})()

    class _Supabase:
        def table(self, name):
            assert name == "projects"
            return _Query()

    monkeypatch.setattr(cli, "get_supabase", _Supabase)

    assert cli.main(["prompt", "--project", PROJECT]) == 0
    assert capsys.readouterr().out.strip() == llm_runner._build_prompt(
        project["description"], project["prompt_template"]
    )


@pytest.mark.parametrize(("woke", "code"), [(True, 0), (False, 1)])
def test_reconcile_sai_conforme_o_sinal(monkeypatch, woke, code):
    monkeypatch.setattr(cli, "wake_auto_review_reconciliation", lambda: woke)
    assert cli.main(["reconcile"]) == code


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
def test_requisicoes_http_nao_encobrem_o_progresso(monkeypatch, name) -> None:
    monkeypatch.setattr(cli, "wake_auto_review_reconciliation", lambda: True)
    logger = logging.getLogger(name)
    monkeypatch.setattr(logger, "level", logging.NOTSET)

    cli.main(["reconcile"])

    assert logger.level == logging.WARNING
