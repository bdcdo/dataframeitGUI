"""Testes de integração de run_llm (issues #377 e #828).

Pré-requisito bloqueante do refactor: hoje nenhum teste chama `run_llm`
diretamente (os outros arquivos `test_llm_runner_*` só cobrem os helpers já
extraídos). Os testes de #377 mockam cliente Supabase e `dataframeit` —
e deixa rodar de verdade a compilação Pydantic, o flatten/filtro de campos e a
classificação de cobertura, para servir de rede de segurança antes de extrair
o laço de pós-processamento por linha (linhas 970-1120).

Cobre os 4 cenários pedidos pela issue: happy path, run parcial (não falha),
run comprometida (RuntimeError) e exceção não tratada persistida.
Os testes de #828 atravessam o dataframeit instalado com cliente LLM local.
"""

import logging
import sys
import warnings
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any

import pandas as pd
import pytest
from pydantic import BaseModel, Field
from supabase import PostgrestAPIError

from services.llm_runner import (
    _PROBE_DOC_ID,
    DEFAULT_LLM_CALL_TIMEOUT_SECONDS,
    DEFAULT_PARALLEL_REQUESTS,
    _jobs,
    _persist_run_error,
    _persist_run_progress,
    _persist_run_progress_now,
    _persist_run_progress_throttled,
    _prepare_llm_model,
    _process_and_save_rows,
    _row_from_result,
    _RowPublisher,
    _RunMetadata,
    init_job,
    run_llm,
)

JOB_ID = "job-1"
PROJECT_ID = "proj-1"


def _field(name: str, description: str, **over) -> dict:
    """Um campo de `projects.pydantic_fields`, com o hash que o save grava."""
    return {
        "id": f"id-{name}",
        "name": name,
        "type": "text",
        "options": None,
        "description": description,
        "hash": f"h-{name}",
        **over,
    }


FIELDS = [_field(f"campo_{c}", f"Campo {c.upper()}") for c in "abc"]

SPLIT_FIELDS = [_field(f"campo_{c}", f"Campo {c.upper()}") for c in "abcd"]

NESTED_FIELDS = [
    _field(
        "q5",
        "Q5",
        subfields=[{"key": "doenca", "label": "Doença", "required": True}],
    )
]

_AUTOR = {"key": "autor", "label": "Autor", "required": True}
_REU = {"key": "reu", "label": "Réu"}

CONDITIONAL_NESTED_FIELDS = [
    _field("has_doc", "Tem documento?", type="single", options=["Sim", "Não"]),
    _field(
        "doc",
        "Doc",
        subfields=[
            {"key": "part_a", "label": "Parte A", "required": True},
            {"key": "part_b", "label": "Parte B", "required": False},
        ],
        condition={"field": "has_doc", "equals": "Sim"},
    ),
]

# Texto do 400 que o Gemini devolve quando o schema é grande demais. Medido
# contra a API real em 2026-08-13 com o schema de 62 campos do projeto
# Zolgensma-Judiciário; o mesmo schema com 31 campos responde 200.
#
# Duas propriedades importam e estão preservadas na cópia: a mensagem não diz
# o que está errado ("Request contains an invalid argument"), e o texto
# `INVALID_ARGUMENT` NÃO casa com o padrão `InvalidArgument` de
# NON_RECOVERABLE_ERRORS por causa do underscore — por isso o dataframeit a
# trata como recuperável e o prefixo é "[Falhou após ...]".
_SCHEMA_RECUSADO = (
    "[Falhou após 3 tentativa(s)] ChatGoogleGenerativeAIError: Error calling "
    "model 'gemini-3.7-flash' (INVALID_ARGUMENT): 400 INVALID_ARGUMENT. "
    "{'error': {'code': 400, 'message': 'Request contains an invalid "
    "argument.', 'status': 'INVALID_ARGUMENT'}}"
)


class _FakeQuery:
    """Fake do query builder do Supabase.

    Aplica os filtros .eq()/.in_()/.is_() de verdade em execute() quando
    `data` é uma lista de rows (ex.: "documents"); um "select_data" em
    formato de dict único (ex.: "projects", uma única row já resolvida)
    passa direto, já que os testes atuais nunca variam entre múltiplos
    projetos. Sem filtro real, uma regressão no `.is_("excluded_at",
    "null")` de run_llm (bug histórico documentado em llm_runner.py —
    docs arquivados voltando a receber resposta LLM) passaria batida por
    este "teste de integração".

    Pelo mesmo motivo, toda resposta é cortada em `max_rows`, como o PostgREST
    faz em silêncio (1000 no Supabase), e sem `.order()` as linhas voltam na
    ordem da lista, que faz o papel da ordem física da tabela (issue #693).

    Um select de lista devolve só as colunas pedidas, para que um teste veja
    quais colunas a leitura baixa, e entende o count embutido do PostgREST
    (`"id, responses(count)"`): conta as linhas da tabela embutida cuja chave
    estrangeira (em `_EMBED_FOREIGN_KEYS`) aponta para a linha, filtradas
    pelos filtros `responses.<coluna>`, que não restringem a tabela de cima.
    """

    # (tabela de cima, tabela embutida) -> coluna da embutida que aponta para
    # o `id` da de cima. Um par ausente é KeyError: um palpite errado contaria
    # zero e faria todo documento parecer pendente.
    _EMBED_FOREIGN_KEYS = {("documents", "responses"): "document_id"}

    def __init__(self, data, on_execute=None, max_rows=1000, columns=None, table=None):
        self._data = data
        self._max_rows = max_rows
        self._columns = columns
        self._table = table
        self._filters: list[tuple[str, str, Any]] = []
        self._single = False
        self._on_execute = on_execute
        self._order: str | None = None
        self._limit: int | None = None

    def order(self, column, *a, **k):
        self._order = column
        return self

    def limit(self, size):
        self._limit = size
        return self

    def gt(self, column, value):
        self._filters.append(("gt", column, value))
        return self

    def eq(self, column, value):
        self._filters.append(("eq", column, value))
        return self

    def neq(self, column, value):
        self._filters.append(("neq", column, value))
        return self

    def in_(self, column, values):
        self._filters.append(("in", column, values))
        return self

    def is_(self, column, value):
        self._filters.append(("is", column, value))
        return self

    def single(self, *a, **k):
        self._single = True
        return self

    def maybe_single(self, *a, **k):
        self._single = True
        return self

    def _filters_of(self, embedded: str | None = None) -> list[tuple[str, str, Any]]:
        """Os filtros da tabela de cima, ou os de uma tabela embutida."""
        if embedded is None:
            return [f for f in self._filters if "." not in f[1]]
        prefix = f"{embedded}."
        return [
            (op, column.removeprefix(prefix), value)
            for op, column, value in self._filters
            if column.startswith(prefix)
        ]

    def _project(self, row: dict) -> dict:
        out: dict = {}
        for token in (t.strip() for t in self._columns.split(",")):
            if token == "*":
                out.update(row)
            elif token.endswith("(count)"):
                assert self._table is not None
                name = token.removesuffix("(count)")
                fk = self._EMBED_FOREIGN_KEYS[(self._table.name, name)]
                filters = self._filters_of(name)
                children = self._table.tables[name].select_data
                count = sum(
                    1
                    for child in children
                    if child.get(fk) == row["id"] and self._matches(child, filters)
                )
                out[name] = [{"count": count}]
            elif "(" in token:
                raise NotImplementedError(f"embed não suportado pelo fake: {token}")
            elif token in row:
                out[token] = row[token]
        return out

    @staticmethod
    def _matches(row: dict, filters) -> bool:
        for op, column, value in filters:
            if op == "eq" and row.get(column) != value:
                return False
            if op == "neq" and row.get(column) == value:
                return False
            if op == "in" and row.get(column) not in value:
                return False
            if op == "gt" and not row[column] > value:
                return False
            if op == "is":
                if value == "null":
                    if row.get(column) is not None:
                        return False
                elif row.get(column) != value:
                    return False
        return True

    def execute(self):
        if self._on_execute is not None:
            self._on_execute(list(self._filters))
        if isinstance(self._data, list):
            own = self._filters_of()
            rows = [r for r in self._data if self._matches(r, own)]
            if self._order is not None:
                rows.sort(key=lambda r: r[self._order])
            rows = rows[: min(self._limit or self._max_rows, self._max_rows)]
            if self._columns is not None:
                rows = [self._project(r) for r in rows]
            if self._table is not None:
                self._table.reads.append((self._columns, list(self._filters), rows))
            if self._single:
                return SimpleNamespace(data=rows[0] if rows else None)
            return SimpleNamespace(data=rows)
        return SimpleNamespace(data=self._data)


class _RaisingQuery(_FakeQuery):
    def execute(self):
        raise self._data


class _FakeTable:
    """Tabela em memória: aceita qualquer chave de payload.

    Por isso não prova que as colunas escritas existem no schema (foi assim
    que `llm_runs.round_id` passou verde sem coluna, #673). Para `llm_runs`,
    esse contrato vive em tests/integration/test_llm_runs_persistence.py,
    contra o Supabase local; os demais writes seguem só com o fake.
    """

    def __init__(self, select_data=None, select_error=None, max_rows=1000):
        self.select_data = select_data
        self.select_error = select_error
        self.max_rows = max_rows
        self.insert_calls: list[dict] = []
        self.update_calls: list[dict] = []
        self.name = ""
        # Preenchidos por _FakeSupabase: as tabelas vizinhas, para o count
        # embutido, e cada leitura feita, como (colunas pedidas, filtros,
        # linhas devolvidas).
        self.tables: dict[str, _FakeTable] = {}
        self.reads: list[tuple[str, list[tuple[str, str, Any]], list[dict]]] = []
        self.operation_log: list[
            tuple[str, str, dict, list[tuple[str, str, object]]]
        ] = []

    def select(self, columns="*", *a, **k):
        if self.select_error is not None:
            return _RaisingQuery(self.select_error)
        return _FakeQuery(
            self.select_data, max_rows=self.max_rows, columns=columns, table=self
        )

    def insert(self, payload):
        def record(filters):
            self.insert_calls.append(payload)
            self.operation_log.append((self.name, "insert", payload, filters))

        return _FakeQuery(payload, on_execute=record)

    def update(self, payload):
        def record(filters):
            self.update_calls.append(payload)
            self.operation_log.append((self.name, "update", payload, filters))

        return _FakeQuery(payload, on_execute=record)


class _FakeSupabase:
    def __init__(
        self,
        tables: dict[str, _FakeTable],
        *,
        rpc_errors: dict[str, Exception | Callable[[dict], Exception | None]]
        | None = None,
    ):
        self._tables = tables
        self._rpc_errors = rpc_errors or {}
        self.rpc_calls: list[tuple[str, dict]] = []
        # rpc_calls só grava sucesso, porque _RaisingQuery levanta antes do
        # on_execute. Isso é fiel ao real e é o que faz _published_responses
        # medir publicação efetiva, mas deixa "recusada" indistinguível de
        # "nunca tentada". rpc_attempts registra a tentativa antes de decidir o
        # erro, e é ele que testemunha o que o laço parou de tentar.
        self.rpc_attempts: list[tuple[str, dict]] = []
        self.operation_log: list[
            tuple[str, str, dict, list[tuple[str, str, object]]]
        ] = []
        for name, table in tables.items():
            table.name = name
            table.tables = tables
            table.operation_log = self.operation_log

    def table(self, name):
        return self._tables[name]

    def rpc(self, name, params):
        # O valor de rpc_errors pode ser a exceção pronta (falha em toda
        # chamada) ou um callable que recebe os params e decide por chamada,
        # devolvendo None para deixar passar — é o que permite falhar num
        # documento só. Discriminar por isinstance e não por callable(): uma
        # classe de exceção também é callable, e um valor legado passado como
        # classe seria chamado em vez de levantado.
        self.rpc_attempts.append((name, params))
        error = self._rpc_errors.get(name)
        if error is not None and not isinstance(error, Exception):
            error = error(params)
        if error is not None:
            return _RaisingQuery(error)

        def record(_filters):
            self.rpc_calls.append((name, params))

        return _FakeQuery(params, on_execute=record)


def _project_row(**overrides) -> dict:
    row: dict = {
        "prompt_template": None,
        "llm_provider": "google",
        "llm_model": "gemini-2.5-flash",
        "llm_kwargs": {},
        "description": None,
        "pydantic_fields": FIELDS,
        "schema_version_major": 1,
        "schema_version_minor": 0,
        "schema_version_patch": 0,
        "current_round_id": "round-1",
    }
    row.update(overrides)
    return row


def _docs(n: int) -> list[dict]:
    # project_id precisa estar presente para o fake filtrar de verdade em
    # .eq("project_id", ...) — a query real roda sobre a tabela inteira,
    # não só as colunas do .select().
    return [
        {
            "id": f"doc-{i}",
            "project_id": PROJECT_ID,
            "text": f"texto {i}",
            "title": f"Doc {i}",
            "external_id": None,
        }
        for i in range(n)
    ]


@dataclass(frozen=True)
class RowResult:
    """Cópia do contrato de `on_row_done` do dataframeit, campo a campo.

    Mesmo nome e mesmos campos da dataclass da biblioteca, para que o fake
    entregue ao runner exatamente o que a biblioteca entrega. O runner lê os
    campos por atributo e não importa a classe, então esta cópia basta.
    """

    index: Any
    position: int
    success: bool
    error: str | None
    values: dict[str, Any]
    elapsed_seconds: float


def _row_result(
    frame: pd.DataFrame, label, position: int, model_class, elapsed_seconds: float
) -> RowResult:
    """O RowResult que a biblioteca montaria para a linha `label` do frame.

    `values` traz as colunas do modelo só em sucesso e vem vazio em erro, e
    `error` é o texto da coluna de erro, o "Sucesso após N retry(s)" incluído:
    são as duas regras do contrato que a conversão do runner precisa honrar.
    """
    success = frame.at[label, "_dataframeit_status"] == "processed"
    return RowResult(
        index=label,
        position=position,
        success=success,
        error=frame.at[label, "_error_details"],
        values=(
            {field: frame.at[label, field] for field in model_class.model_fields}
            if success
            else {}
        ),
        elapsed_seconds=elapsed_seconds,
    )


def _deliver_rows(
    frame: pd.DataFrame,
    model_class,
    on_row_done: Callable[[RowResult], None],
    *,
    row_hook: Callable[[int], None] | None,
    callback_threads: int | None,
    skip_callback_for: set[str],
    elapsed_seconds: float,
) -> None:
    """Chama `on_row_done` uma vez por linha, como a biblioteca.

    Fiel em dois pontos do contrato: exceção do callback vira
    `warnings.warn` e não interrompe as linhas seguintes, e com
    `callback_threads` as chamadas saem de várias threads ao mesmo tempo, como
    saem dos workers da biblioteca. Sem `callback_threads` elas saem da thread
    que chamou o dataframeit, que é também o caso raro da biblioteca paralela
    em que o worker morre antes de gravar a linha. `row_hook(position)` roda antes de cada
    callback, com a chamada do dataframeit ainda em curso, e é por ele que um
    teste observa o estado no meio da rodada.
    """

    def deliver(position: int, label) -> None:
        if row_hook is not None:
            row_hook(position)
        if frame.at[label, "id"] in skip_callback_for:
            return
        result = _row_result(frame, label, position, model_class, elapsed_seconds)
        try:
            on_row_done(result)
        except Exception as exc:
            warnings.warn(f"on_row_done levantou: {exc!r}", stacklevel=2)

    labels = list(frame.index)
    if callback_threads is None:
        for position, label in enumerate(labels):
            deliver(position, label)
        return
    with ThreadPoolExecutor(max_workers=callback_threads) as pool:
        for future in [
            pool.submit(deliver, position, label)
            for position, label in enumerate(labels)
        ]:
            future.result()


def _make_fake_dataframeit(
    row_specs: dict[str, dict],
    calls: list[dict] | None = None,
    errors: dict[str, str] | None = None,
    error_always: str | None = None,
    max_schema_fields: int | None = None,
    retry_success: bool = False,
    probe_errors: list[str | None] | None = None,
    *,
    row_hook: Callable[[int], None] | None = None,
    callback_threads: int | None = None,
    skip_callback_for: set[str] | None = None,
    elapsed_seconds: float = 1.0,
):
    """row_specs: {doc_id: {field: value}}.

    Campos ausentes do spec de um doc simulam resposta incompleta do
    provider (o dataframeit real também não garante 100% de cobertura).

    errors: {doc_id: mensagem de _error_details}. Espelha o ponto central do
    dataframeit real — ele NÃO propaga exceção do provider: marca a linha com
    `_dataframeit_status='error'`, escreve a mensagem em `_error_details` e
    devolve o frame como se tivesse dado certo.

    Os três modos de erro são distintos de propósito, porque é justamente
    entre eles que o canário precisa discriminar:

    - `errors` falha em documentos nomeados e **passa** em qualquer outro
      texto — é o erro que depende do documento (azar pontual);
    - `error_always` falha em toda linha, seja qual for o texto — é o erro de
      configuração (modelo inexistente, chave inválida);
    - `max_schema_fields` falha quando o schema passa de N campos e passa
      abaixo disso — é a recusa de schema medida em produção contra o Gemini
      (`400 INVALID_ARGUMENT`), que não depende do documento nem do modelo,
      só do tamanho do que se pediu.

    `retry_success` não é um modo de erro: é **sucesso** que passou por retry.
    A lib real escreve `"Sucesso após N retry(s)"` em `_error_details`
    mantendo o status `'processed'`, e reproduzir isso é o que permite testar
    que ninguém confunda a mensagem com uma recusa.

    `probe_errors` roteia as sondas de texto trivial, em ordem: cada elemento
    é a mensagem daquela sonda (ou None para passar), e depois que a lista
    acaba a sonda volta ao comportamento normal. Serve para escrever o que os
    outros modos não conseguem — um provider que muda de resposta entre uma
    sonda e a seguinte, como acontece quando um 429 cai no meio da bisseção.

    Duas fidelidades a mais, ambas atrás de bug encontrado em revisão:

    - o frame recebido é mutado **in-place**, como faz o dataframeit
      (`to_pandas` devolve o mesmo objeto e `_setup_columns` escreve nele);
    - num frame que já tenha as colunas do modelo, a lib avisa e devolve
      **sem chamar o provider**. Sem esse ramo aqui, um chamador que rode duas
      vezes sobre o mesmo frame parece funcionar no teste e perde o documento
      em produção.

    Com `on_row_done`, o fake chama o callback por linha antes de devolver,
    nos termos de `_deliver_rows`. `skip_callback_for` deixa de chamá-lo para
    os documentos nomeados, para simular uma biblioteca que quebra o contrato.
    """
    errors = errors or {}
    sondas_restantes = list(probe_errors or [])

    def _fake(batch_df, model_class, prompt_template, **kwargs):
        ja_processado = [c for c in model_class.model_fields if c in batch_df.columns]
        if ja_processado and not kwargs.get("resume"):
            # Nem registra em `calls`: nenhuma chamada ao provider aconteceu.
            return batch_df.copy()
        if calls is not None:
            calls.append(
                {
                    "document_ids": list(batch_df["id"]),
                    "model_fields": set(model_class.model_fields),
                    "prompt_template": prompt_template,
                    "kwargs": kwargs,
                }
            )
        schema_recusado = (
            max_schema_fields is not None
            and len(model_class.model_fields) > max_schema_fields
        )

        e_sonda = list(batch_df["id"]) == [_PROBE_DOC_ID]
        sonda_roteada = e_sonda and sondas_restantes

        def _erro(doc_id):
            if sonda_roteada:
                return sondas_restantes.pop(0)
            if error_always:
                return error_always
            if schema_recusado:
                return _SCHEMA_RECUSADO
            return errors.get(doc_id)

        detalhes = [_erro(doc_id) for doc_id in batch_df["id"]]
        # Linha que falhou não ganha resposta nenhuma: no dataframeit real a
        # exceção sobe antes da escrita das colunas, que ficam com o None que
        # `_setup_columns` criou. Preencher aqui apesar do erro faria um
        # documento perdido parecer completo — o teste mediria a contagem de
        # chamadas e não o dano.
        for field in model_class.model_fields:
            batch_df[field] = [
                None if erro is not None else row_specs.get(doc_id, {}).get(field)
                for doc_id, erro in zip(batch_df["id"], detalhes, strict=True)
            ]
        batch_df["_dataframeit_status"] = [
            "error" if d is not None else "processed" for d in detalhes
        ]
        batch_df["_error_details"] = [
            d
            if d is not None
            else ("Sucesso após 1 retry(s)" if retry_success else None)
            for d in detalhes
        ]
        on_row_done = kwargs.get("on_row_done")
        if on_row_done is not None:
            _deliver_rows(
                batch_df,
                model_class,
                on_row_done,
                row_hook=row_hook,
                callback_threads=callback_threads,
                skip_callback_for=skip_callback_for or set(),
                elapsed_seconds=elapsed_seconds,
            )
        return batch_df.copy()

    return _fake


def _build_supabase(
    project_row,
    docs,
    *,
    documents_error=None,
    rpc_errors: dict[str, Exception | Callable[[dict], Exception | None]] | None = None,
) -> _FakeSupabase:
    return _FakeSupabase(
        {
            "projects": _FakeTable(select_data=project_row),
            "documents": _FakeTable(select_data=docs, select_error=documents_error),
            "responses": _FakeTable(),
            "llm_runs": _FakeTable(),
        },
        rpc_errors=rpc_errors,
    )


def _run_llm_sync(
    monkeypatch,
    sb: _FakeSupabase,
    row_specs: dict[str, dict],
    *,
    dataframeit_calls: list[dict] | None = None,
    dataframeit_errors: dict[str, str] | None = None,
    dataframeit_error_always: str | None = None,
    max_schema_fields: int | None = None,
    retry_success: bool = False,
    probe_errors: list[str | None] | None = None,
    **fake_options,
) -> None:
    monkeypatch.setattr("services.llm_runner.get_supabase", lambda: sb)
    monkeypatch.setitem(
        sys.modules,
        "dataframeit",
        SimpleNamespace(
            dataframeit=_make_fake_dataframeit(
                row_specs,
                dataframeit_calls,
                dataframeit_errors,
                dataframeit_error_always,
                max_schema_fields,
                retry_success,
                probe_errors,
                **fake_options,
            )
        ),
    )
    init_job(JOB_ID, PROJECT_ID, "all")
    run_llm(JOB_ID, PROJECT_ID)


def _last_update_where(table: _FakeTable, **kv) -> dict | None:
    for payload in reversed(table.update_calls):
        if all(payload.get(k) == v for k, v in kv.items()):
            return payload
    return None


def _published_responses(sb: _FakeSupabase) -> list[dict]:
    return [
        params["p_response"]
        for name, params in sb.rpc_calls
        if name == "publish_latest_llm_response"
    ]


def _api_error(code, message: str) -> PostgrestAPIError:
    """APIError de verdade, montado como o postgrest o monta.

    O construtor recebe o dict do corpo de erro do PostgREST e lê `code`,
    `message`, `hint` e `details` dele. `code` chega como str no caminho normal
    (o SQLSTATE que o Postgres devolveu) e como int quando o corpo não é JSON
    parseável — daí a anotação frouxa aqui.
    """
    return PostgrestAPIError(
        {"message": message, "code": code, "hint": None, "details": None}
    )


def _failing_publish(failures: dict[str, PostgrestAPIError]):
    """Injeta falha da RPC de publicação só nos documentos nomeados."""

    def decide(params: dict) -> PostgrestAPIError | None:
        return failures.get(params["p_response"]["document_id"])

    return decide


def _published_doc_ids(sb: _FakeSupabase) -> list[str]:
    return [row["document_id"] for row in _published_responses(sb)]


def _attempted_doc_ids(sb: _FakeSupabase) -> list[str]:
    """Documentos cuja publicação foi tentada, tenham sido aceitos ou não."""
    return [
        params["p_response"]["document_id"]
        for name, params in sb.rpc_attempts
        if name == "publish_latest_llm_response"
    ]


def teardown_function(_fn):
    _jobs.clear()


@pytest.mark.parametrize("pydantic_fields", [None, []])
def test_run_llm_sem_perguntas_termina_em_erro_sem_chamar_o_llm(
    monkeypatch, pydantic_fields
):
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(pydantic_fields=pydantic_fields), _docs(1))

    _run_llm_sync(monkeypatch, sb, {}, dataframeit_calls=dataframeit_calls)

    assert dataframeit_calls == []
    assert _published_responses(sb) == []
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "não tem perguntas" in error_update["error_message"]


def test_run_llm_happy_path(monkeypatch):
    docs = _docs(2)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(
        _project_row(
            pydantic_fields=[
                _field("campo_a", "Campo A", hash="ha"),
                _field("campo_b", "Campo B", hash=None),
                _field("campo_c", "Campo C"),
            ]
        ),
        docs,
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    inserts = _published_responses(sb)
    assert len(inserts) == 2
    assert all(
        row["is_partial"] is False and row["is_latest"] is True for row in inserts
    )
    assert all(row["llm_error"] is None for row in inserts)
    assert all(row["round_id"] == "round-1" for row in inserts)
    assert all(
        row["answer_field_hashes"]
        == {"campo_a": "ha", "campo_b": None, "campo_c": "h-campo_c"}
        for row in inserts
    )

    completion = _last_update_where(sb.table("llm_runs"), status="completed")
    assert completion is not None
    assert "error_message" not in completion  # sem warnings no happy path

    # A run não escreve no projeto: desfaria um schema salvo durante ela.
    assert sb.table("projects").update_calls == []

    snapshot = next(
        payload
        for payload in sb.table("llm_runs").update_calls
        if "document_count" in payload
    )
    assert snapshot["round_id"] == "round-1"


def test_run_llm_preserves_captured_round_and_aborts_on_non_api_error(
    monkeypatch,
):
    """A outra metade da régua: o que não vem do banco aborta a run inteira.

    O nome anterior prometia cobertura de rodada obsoleta que este teste não
    dá — ele injeta RuntimeError, não um APIError com P0R01, e por isso segue
    verde por mérito sob a régua nova. Quem cobre o P0R01 é
    test_run_llm_stale_round_from_the_database_aborts_the_whole_run.
    """
    docs = _docs(1)
    sb = _build_supabase(
        _project_row(current_round_id="round-captured"),
        docs,
        rpc_errors={
            "publish_latest_llm_response": RuntimeError(
                "round changed while LLM run was processing"
            )
        },
    )

    _run_llm_sync(
        monkeypatch,
        sb,
        {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}},
    )

    snapshot = next(
        payload
        for payload in sb.table("llm_runs").update_calls
        if "document_count" in payload
    )
    assert snapshot["round_id"] == "round-captured"
    assert _jobs[JOB_ID]["status"] == "error"
    assert _jobs[JOB_ID]["error_type"] == "RuntimeError"
    assert _jobs[JOB_ID]["errors"] == ["round changed while LLM run was processing"]
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert error_update["error_message"] == (
        "round changed while LLM run was processing"
    )


def test_run_llm_routes_kwargs_without_leaking_internal_options(monkeypatch):
    docs = _docs(1)
    row_specs = {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            llm_kwargs={
                "include_justifications": True,
                "parallel_requests": 2,
                "rate_limit_delay": 0.25,
                "partial_coverage_threshold": 0.4,
                "run_failure_threshold": 0.9,
                "resume": True,
                "track_tokens": True,
                "temperature": 0.2,
            }
        ),
        docs,
    )

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    assert len(dataframeit_calls) == 1
    kwargs = dataframeit_calls[0]["kwargs"]
    assert kwargs["parallel_requests"] == 2
    assert kwargs["rate_limit_delay"] == 0.25
    assert kwargs["resume"] is False
    assert kwargs["track_tokens"] is True
    # O prazo por chamada entra sem o projeto pedir: é o default do runner, e é
    # este kwarg que chega ao init_chat_model do langchain.
    assert kwargs["model_kwargs"] == {
        "temperature": 0.2,
        "timeout": DEFAULT_LLM_CALL_TIMEOUT_SECONDS,
    }
    for internal_key in [
        "include_justifications",
        "partial_coverage_threshold",
        "run_failure_threshold",
    ]:
        assert internal_key not in kwargs
        assert internal_key not in kwargs["model_kwargs"]


@pytest.mark.parametrize("temperature", [None, 0])
def test_run_llm_with_real_dataframeit_preserves_provider_kwargs_and_justifications(
    monkeypatch, temperature
):
    """Exercise the installed package through chat creation, without network I/O."""
    from langchain import chat_models

    client_kwargs = []
    model_fields = []

    class FakeChat:
        def with_structured_output(self, model, *, include_raw):
            assert include_raw is True
            model_fields.append(set(model.model_fields))

            class FakeStructuredChat:
                def invoke(self, _messages):
                    values = {name: f"resposta {name}" for name in model.model_fields}
                    return {"parsed": model.model_validate(values), "raw": None}

            return FakeStructuredChat()

    def create_chat(_model, **kwargs):
        client_kwargs.append(kwargs)
        return FakeChat()

    monkeypatch.setattr(chat_models, "init_chat_model", create_chat)
    project_kwargs = {"include_justifications": True}
    if temperature is not None:
        project_kwargs["temperature"] = temperature
    sb = _build_supabase(
        _project_row(
            llm_provider="openai", llm_model="fake", llm_kwargs=project_kwargs
        ),
        _docs(1),
    )
    monkeypatch.setattr("services.llm_runner.get_supabase", lambda: sb)
    init_job(JOB_ID, PROJECT_ID, "all")
    run_llm(JOB_ID, PROJECT_ID)

    assert _jobs[JOB_ID]["status"] == "completed"
    assert len(client_kwargs) == 1
    assert client_kwargs[0].get("temperature") == temperature
    assert ("temperature" in client_kwargs[0]) is (temperature is not None)
    assert "include_justifications" not in client_kwargs[0]
    assert "campo_a_justification" in model_fields[0]
    published = _published_responses(sb)
    assert len(published) == 1
    assert published[0]["justifications"]["campo_a"] == "resposta campo_a_justification"


def test_real_dataframeit_rejects_legacy_condition_and_text_column_collision(
    monkeypatch,
):
    from dataframeit import dataframeit
    from langchain import chat_models

    monkeypatch.setattr(
        chat_models,
        "init_chat_model",
        lambda *_args, **_kwargs: pytest.fail("nenhum cliente LLM deve ser criado"),
    )

    class LegacyCondition(BaseModel):
        campo: str = Field(
            json_schema_extra={"condition": {"field": "id", "equals": "1"}}
        )

    class CollidingField(BaseModel):
        texto: str

    frame = pd.DataFrame([{"id": "1", "texto": "documento"}])
    with pytest.raises(ValueError, match="condition.*use_search"):
        dataframeit(
            frame.copy(), LegacyCondition, "{texto}", model="fake", provider="openai"
        )
    with pytest.raises(ValueError, match="campo 'texto'.*coluna de texto"):
        dataframeit(
            frame.copy(), CollidingField, "{texto}", model="fake", provider="openai"
        )


def test_real_dataframeit_marks_blank_text_without_calling_provider(monkeypatch):
    from dataframeit import dataframeit
    from langchain import chat_models

    def unexpected_chat(*_args, **_kwargs):
        pytest.fail("texto vazio não deve chegar ao cliente LLM")

    monkeypatch.setattr(chat_models, "init_chat_model", unexpected_chat)

    class Answer(BaseModel):
        campo: str

    with pytest.warns(UserWarning, match=r"1 linha\(s\) sem texto"):
        result = dataframeit(
            pd.DataFrame([{"id": "1", "texto": "  "}]),
            Answer,
            "{texto}",
            model="fake",
            provider="openai",
        )
    assert result.at[0, "_dataframeit_status"] == "error"
    assert result.at[0, "_error_details"] == "Texto ausente"


def test_run_llm_repassa_timeout_do_projeto_em_vez_do_default(monkeypatch):
    """`timeout` gravado em llm_kwargs vence o default do runner.

    O projeto que escolheu outro prazo (um modelo mais lento, por exemplo) tem
    de ver o valor dele chegar ao dataframeit, e não os 600 s do default.
    """
    docs = _docs(1)
    row_specs = {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(llm_kwargs={"timeout": 1800}), docs)

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    assert len(dataframeit_calls) == 1
    assert dataframeit_calls[0]["kwargs"]["model_kwargs"]["timeout"] == 1800


def test_run_llm_faz_uma_chamada_so_depois_do_canario(monkeypatch):
    """Depois do canário, todos os documentos vão numa chamada só.

    Cinco documentos com parallel_requests=2 é o caso que discrimina: em lotes
    de parallel_requests a run sairia em [doc-0], [doc-1, doc-2], [doc-3,
    doc-4], cada lote esperando o documento mais lento do anterior. A fila
    contínua é da biblioteca, que recebe o parallel_requests e repõe o worker
    assim que um documento volta.
    """
    docs = _docs(5)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(
        _project_row(llm_kwargs={"parallel_requests": 2}),
        docs,
    )
    # Relógio que anda 5 s a cada leitura: o throttle de 2 s, que a gravação
    # da fase `processing` abre, já passou quando o canário publica.
    relogio = iter(range(0, 10_000, 5))
    monkeypatch.setattr(
        "services.llm_runner.time", SimpleNamespace(time=lambda: float(next(relogio)))
    )

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    assert [call["document_ids"] for call in dataframeit_calls] == [
        ["doc-0"],
        ["doc-1", "doc-2", "doc-3", "doc-4"],
    ]
    assert all(call["kwargs"]["parallel_requests"] == 2 for call in dataframeit_calls)
    # O canário é lido pelo frame; só a chamada grande publica pelo callback.
    assert dataframeit_calls[0]["kwargs"]["on_row_done"] is None
    assert callable(dataframeit_calls[1]["kwargs"]["on_row_done"])
    assert _jobs[JOB_ID]["status"] == "completed"
    assert _jobs[JOB_ID]["progress"] == 5
    assert _published_doc_ids(sb) == [d["id"] for d in docs]
    # A publicação do canário, a primeira, passa pelo heartbeat com throttle.
    assert any(
        update.get("progress") == 1 for update in sb.table("llm_runs").update_calls
    )


def test_run_llm_usa_20_requisicoes_paralelas_quando_o_projeto_nao_escolhe(
    monkeypatch,
):
    docs = _docs(2)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(llm_kwargs={}), docs)

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    assert DEFAULT_PARALLEL_REQUESTS == 20
    assert all(call["kwargs"]["parallel_requests"] == 20 for call in dataframeit_calls)


def test_run_llm_publica_e_avanca_o_progresso_antes_de_a_chamada_retornar(
    monkeypatch,
):
    """Cada documento chega a `responses` assim que volta, não no fim da run.

    O `row_hook` do fake roda antes do callback de cada linha, com a chamada
    do dataframeit ainda em curso: o que ele enxerga é o estado que a tela e o
    banco teriam no meio da rodada. Antes da fila contínua nada era publicado
    até o último lote fechar.
    """
    docs = _docs(4)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    sb = _build_supabase(_project_row(), docs)
    # Relógio que anda 5 s a cada leitura: desliga o throttle de 2 s do
    # heartbeat, para que toda linha publicada persista o progresso em
    # llm_runs e o teste possa ler o valor de lá.
    relogio = iter(range(0, 10_000, 5))
    monkeypatch.setattr(
        "services.llm_runner.time", SimpleNamespace(time=lambda: float(next(relogio)))
    )
    observado: dict[int, dict] = {}

    def no_meio(position: int) -> None:
        observado[position] = {
            "publicados": list(_published_doc_ids(sb)),
            "progresso": _jobs[JOB_ID]["progress"],
            "eta": _jobs[JOB_ID]["eta_seconds"],
            "progresso_persistido": [
                u["progress"]
                for u in sb.table("llm_runs").update_calls
                if "progress" in u and "status" not in u
            ],
        }

    _run_llm_sync(monkeypatch, sb, row_specs, row_hook=no_meio, elapsed_seconds=10.0)

    assert _jobs[JOB_ID]["status"] == "completed"
    # Antes do callback de doc-2 (posição 1 da chamada grande), doc-0 (canário)
    # e doc-1 já estão publicados, a tela já conta 2 e o banco também.
    meio = observado[1]
    assert meio["publicados"] == ["doc-0", "doc-1"]
    assert meio["progresso"] == 2
    assert meio["progresso_persistido"][-1] == 2
    # ETA = latência média (10 s) ÷ parallel_requests (20) × restantes (2).
    assert meio["eta"] == 1.0
    assert observado[2]["publicados"] == ["doc-0", "doc-1", "doc-2"]


def test_run_llm_fase_fica_processing_ate_o_fim_na_chamada_unica(monkeypatch):
    docs = _docs(3)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    fases: list[str] = []

    def registra_fase(_params: dict) -> None:
        fases.append(_jobs[JOB_ID]["phase"])
        return None

    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={"publish_latest_llm_response": registra_fase},
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    assert fases == ["processing"] * 3


def test_run_llm_linha_do_callback_publica_o_mesmo_que_o_laco_do_frame():
    """A resposta publicada pelo callback é idêntica à do laço sobre o frame.

    Mesma rodada do fake, lida pelos dois caminhos: o frame que o dataframeit
    devolve, como o canário e a via de lotes publicam, e os RowResult do
    callback, convertidos por `_row_from_result`. As linhas cobrem os casos
    em que a conversão poderia divergir: sucesso após retry (texto na coluna
    de erro com success=True), parcial, erro do provider e texto ausente (os
    dois com success=False e values vazio).
    """
    docs = _docs(4)
    row_specs = {
        doc["id"]: {
            "campo_a": "a",
            "campo_b": "b",
            "campo_c": "c",
            "campo_a_justification": "porque sim",
        }
        for doc in docs
    }
    row_specs["doc-1"] = {"campo_a": "a"}
    frame = pd.DataFrame([{"id": d["id"], "texto": d["text"]} for d in docs])
    prepared = _prepare_llm_model(FIELDS, True)
    resultados: list[RowResult] = []
    fake = _make_fake_dataframeit(
        row_specs,
        errors={"doc-2": "[Erro não-recuperável] boom", "doc-3": "Texto ausente"},
        retry_success=True,
    )
    devolvido = fake(
        frame.copy(), prepared.model_class, "prompt", on_row_done=resultados.append
    )
    run = _RunMetadata(
        project_id=PROJECT_ID,
        round_id="round-1",
        llm_provider="google",
        llm_model="gemini",
        answer_field_hashes={},
        schema_version_major=1,
        schema_version_minor=0,
        schema_version_patch=0,
    )

    def publica(entrada) -> tuple[list[dict], dict, object]:
        sb = _build_supabase(_project_row(), docs)
        estado = {
            "processed_complete": 0,
            "processed_partial": 0,
            "processed_empty": 0,
            "questions_expected": 0,
            "questions_missing": Counter(),
            "last_progress_persist": 0.0,
        }
        publisher = _RowPublisher(sb, JOB_ID, estado, prepared, 0.5, run)
        entrada(publisher)
        # O instante do último heartbeat é do relógio, não da linha.
        estado.pop("last_progress_persist")
        return _published_responses(sb), estado, publisher.outcome()

    def pelo_frame(publisher):
        _process_and_save_rows(publisher, devolvido)

    def pelo_callback(publisher):
        for resultado in resultados:
            doc_id = frame.at[resultado.index, "id"]
            publisher.publish(_row_from_result(resultado, doc_id))

    # A linha convertida é a própria linha do frame, coluna a coluna, e não só
    # algo que publica igual: hoje a publicação não lê o status, mas o
    # `_row_error` lê, e uma conversão que errasse o status passaria pela
    # comparação de payloads sem ser vista.
    for resultado in resultados:
        linha = _row_from_result(resultado, frame.at[resultado.index, "id"])
        do_frame = devolvido.loc[resultado.index]
        assert linha == {coluna: do_frame[coluna] for coluna in linha}
        # Campo ausente da linha convertida é vazio no frame. O pandas guarda
        # esse vazio como NaN ou None, e o runner trata os dois igual
        # (`_is_nan` em `_extract_answers_from_row`).
        assert all(
            pd.isna(do_frame[campo])
            for campo in prepared.model_class.model_fields
            if campo not in linha
        )

    esperado = publica(pelo_frame)
    obtido = publica(pelo_callback)
    assert len(esperado[0]) == 4
    assert obtido == esperado
    # E os casos estão de fato presentes, para a igualdade valer algo.
    por_doc = {r["document_id"]: r for r in esperado[0]}
    # Sucesso após retry: `error` preenchido com success=True. O status sai de
    # `success`, então a resposta é completa, não uma falha.
    sucesso_com_retry = next(r for r in resultados if r.index == 0)
    assert sucesso_com_retry.success is True
    assert sucesso_com_retry.error == "Sucesso após 1 retry(s)"
    assert por_doc["doc-0"]["is_partial"] is False
    assert set(por_doc["doc-0"]["answers"]) == {"campo_a", "campo_b", "campo_c"}
    assert por_doc["doc-0"]["justifications"] == {"campo_a": "porque sim"}
    # E não é erro: o texto do retry não vai para `llm_error` (issue #698).
    assert por_doc["doc-0"]["llm_error"] is None
    assert por_doc["doc-1"]["is_partial"] is True
    assert "boom" in por_doc["doc-2"]["llm_error"]
    # Texto vazio: a biblioteca chama o callback com success=False.
    assert "Texto ausente" in por_doc["doc-3"]["llm_error"]
    assert por_doc["doc-3"]["answers"] == {}


def test_run_llm_publica_pelo_frame_a_linha_que_o_callback_nao_entregou(
    monkeypatch,
):
    """Biblioteca que pula o callback numa linha não perde a resposta.

    O contrato promete o callback em toda linha; se ele falhar, a resposta
    sai do frame devolvido, em vez de sumir com o LLM já pago.
    """
    docs = _docs(4)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs, skip_callback_for={"doc-2"})

    assert _jobs[JOB_ID]["status"] == "completed"
    assert _published_doc_ids(sb) == ["doc-0", "doc-1", "doc-3", "doc-2"]
    assert _jobs[JOB_ID]["progress"] == 4


def test_run_llm_callback_de_varias_threads_publica_cada_documento_uma_vez(
    monkeypatch,
):
    # Os callbacks saem dos workers da biblioteca ao mesmo tempo. Sem o lock
    # do publicador, contadores e progresso perderiam incrementos e a RPC
    # poderia sair duplicada.
    docs = _docs(41)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs, callback_threads=8)

    assert _jobs[JOB_ID]["status"] == "completed"
    publicados = _published_doc_ids(sb)
    assert sorted(publicados) == sorted(d["id"] for d in docs)
    assert len(publicados) == 41
    assert _jobs[JOB_ID]["progress"] == 41
    assert _jobs[JOB_ID]["processed_complete"] == 41


def test_run_llm_falhas_seguidas_dentro_do_callback_abortam_com_threads(
    monkeypatch,
):
    """O corte por falhas seguidas vale quando elas chegam pelo callback.

    A biblioteca não aborta por exceção do callback, então é o publicador que
    para de tentar e a run que relança depois da chamada. Com várias threads a
    ordem das linhas muda, mas com todas recusadas a quinta recusa é sempre a
    última tentativa: nenhuma linha passa pelo lock depois do corte.
    """
    docs = _docs(12)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    falhas = {
        f"doc-{i}": _api_error("42501", "new row violates row-level security policy")
        for i in range(1, 12)
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={"publish_latest_llm_response": _failing_publish(falhas)},
    )

    with warnings.catch_warnings(record=True) as avisos:
        warnings.simplefilter("always")
        _run_llm_sync(monkeypatch, sb, row_specs, callback_threads=4)

    assert _published_doc_ids(sb) == ["doc-0"]
    assert len(_attempted_doc_ids(sb)) == 6
    assert _jobs[JOB_ID]["status"] == "error"
    assert "5 falhas seguidas" in _jobs[JOB_ID]["errors"][0]
    # O handler guarda a exceção em vez de deixá-la virar aviso da biblioteca.
    assert not [a for a in avisos if "on_row_done" in str(a.message)]


def test_run_llm_via_de_lotes_de_campos_publica_no_fim_com_fase_saving(
    monkeypatch,
):
    """Canário recusado por schema: o resto da run publica só depois da fusão.

    Cada chamada por lote de campos devolve só parte das colunas; publicar
    pelo callback gravaria resposta parcial. O canário, que já saiu completo
    do refazer, publica na hora; os demais esperam todas as chamadas, sob a
    fase 'saving'.
    """
    docs = _docs(4)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs}
    calls: list[dict] = []
    publicacoes: list[tuple[str, str, int]] = []

    def registra(params: dict) -> None:
        publicacoes.append(
            (params["p_response"]["document_id"], _jobs[JOB_ID]["phase"], len(calls))
        )
        return None

    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
        rpc_errors={"publish_latest_llm_response": registra},
    )

    _run_llm_sync(
        monkeypatch, sb, row_specs, dataframeit_calls=calls, max_schema_fields=4
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    # Só as duas chamadas por lote sobre o resto recebem callback, e ele não
    # publica: as asserções de fase abaixo provam isso.
    assert all(call["kwargs"]["on_row_done"] is None for call in calls[:-2])
    assert all(callable(call["kwargs"]["on_row_done"]) for call in calls[-2:])
    doc0, *resto = publicacoes
    assert doc0[0] == "doc-0"
    assert doc0[1] == "processing"
    assert doc0[2] < len(calls)
    assert [p[0] for p in resto] == ["doc-1", "doc-2", "doc-3"]
    assert all(fase == "saving" for _, fase, _ in resto)
    assert all(n == len(calls) for _, _, n in resto)
    for r in _published_responses(sb):
        assert set(r["answers"]) == set(campos)


def test_run_llm_via_de_lotes_de_campos_renova_o_heartbeat_entre_as_chamadas(
    monkeypatch,
):
    """Na via de lotes, o heartbeat e o progresso andam durante as chamadas.

    Caso medido em revisão: 9 documentos, parallel_requests=2 e schema
    partido em 2 lotes. Sem callback nas chamadas por lote, o único
    `_persist_run_progress` entre o canário e o fim saía depois da última
    chamada, e numa run real cada chamada por lote leva dezenas de minutos,
    mais que o corte de `mark_stale_runs_as_error`. Cada persistência é
    registrada com o número de chamadas ao dataframeit já feitas, que diz em
    qual chamada ela aconteceu.
    """
    docs = _docs(9)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True, "parallel_requests": 2},
        ),
        docs,
    )
    # Relógio que anda 5 s a cada leitura: desliga o throttle de 2 s, para que
    # cada renovação que o código tenta chegue a `llm_runs`.
    relogio = iter(range(0, 10_000, 5))
    monkeypatch.setattr(
        "services.llm_runner.time", SimpleNamespace(time=lambda: float(next(relogio)))
    )
    persistidos: list[tuple[int, int]] = []
    from services import llm_runner

    original = llm_runner._persist_run_progress

    def registra(sb_, job_id, jobs_state):
        persistidos.append((len(calls), jobs_state["progress"]))
        return original(sb_, job_id, jobs_state)

    monkeypatch.setattr("services.llm_runner._persist_run_progress", registra)

    _run_llm_sync(
        monkeypatch, sb, row_specs, dataframeit_calls=calls, max_schema_fields=4
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    assert _jobs[JOB_ID]["progress"] == 9
    primeiro_lote, ultimo_lote = len(calls) - 1, len(calls)
    durante = [(n, p) for n, p in persistidos if n in (primeiro_lote, ultimo_lote)]
    # Heartbeat dentro da primeira chamada por lote, antes de a segunda
    # começar: é o intervalo que ficava sem nenhuma renovação.
    assert any(n == primeiro_lote for n, _ in durante)
    progressos = [p for _, p in durante]
    assert progressos == sorted(progressos)
    assert progressos[-1] == 9
    # Um documento só conta quando o último lote dele volta: as 8 linhas do
    # primeiro lote valem 4 documentos, somados ao canário.
    assert max(p for n, p in durante if n == primeiro_lote) == 5
    assert set(range(1, 10)) <= set(progressos)


def test_run_llm_fatal_do_publicador_prevalece_sobre_excecao_da_biblioteca(
    monkeypatch,
):
    """Se o dataframeit levanta depois de um `fatal`, a run registra o `fatal`.

    A publicação de doc-1 recebe a recusa de rodada trocada, que vira `fatal`;
    em seguida a chamada do dataframeit levanta por conta própria. A causa é a
    rodada, e é ela que precisa chegar à mensagem de erro.
    """
    docs = _docs(4)
    row_specs = {
        doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={
            "publish_latest_llm_response": _failing_publish(
                {"doc-1": _api_error("P0R01", "rodada trocada")}
            )
        },
    )

    def quebra_depois_do_primeiro(position: int) -> None:
        if position == 1:
            raise RuntimeError("biblioteca quebrou")

    _run_llm_sync(monkeypatch, sb, row_specs, row_hook=quebra_depois_do_primeiro)

    assert _jobs[JOB_ID]["status"] == "error"
    erro = _jobs[JOB_ID]["errors"][0]
    assert "deixou de ser a corrente" in erro
    assert "biblioteca quebrou" not in erro


def test_progresso_nao_carrega_campos_de_lote(monkeypatch):
    # Com a fila contínua (#830) a rodada não se divide em lotes de documentos,
    # e `current_batch`/`total_batches` ficavam sempre em 0 (#832). Os dois
    # saíram do estado vivo.
    sb = _build_supabase(_project_row(), _docs(1))
    _run_llm_sync(
        monkeypatch, sb, {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    )

    campos_de_lote = {"current_batch", "total_batches"}
    assert _jobs[JOB_ID]["status"] == "completed"
    assert campos_de_lote.isdisjoint(_jobs[JOB_ID])


def test_run_llm_zero_failure_threshold_allows_complete_run(monkeypatch):
    docs = _docs(1)
    row_specs = {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    sb = _build_supabase(
        _project_row(llm_kwargs={"run_failure_threshold": 0}),
        docs,
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    assert _last_update_where(sb.table("llm_runs"), status="completed") is not None


def test_run_llm_flattens_nested_model_before_adding_justifications(monkeypatch):
    docs = _docs(1)
    row_specs = {
        "doc-0": {
            "q5__doenca": "AME",
            "q5__doenca_justification": "O documento identifica AME.",
        }
    }
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            pydantic_fields=NESTED_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
    )

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    model_fields = dataframeit_calls[0]["model_fields"]
    assert "q5__doenca" in model_fields
    assert "q5__doenca_justification" in model_fields
    assert "q5_justification" not in model_fields
    inserted = _published_responses(sb)[0]
    assert inserted["answers"] == {"q5": {"doenca": "AME"}}
    assert inserted["justifications"] == {"q5": "doenca: O documento identifica AME."}


def test_run_llm_flattens_conditional_nested_model_and_prunes_hidden_parent(
    monkeypatch,
):
    """O composto condicional (`Optional[_x_fields]`) também é achatado.

    Sem desembrulhar o `Optional`, o pai ia aninhado ao provider — a falha
    silenciosa do Gemini que o achatamento existe para evitar. Achatado, o
    subcampo obrigatório não pode obrigar o LLM a inventar valor quando o pai
    está oculto, e a condição do pai continua podando a resposta (#525).
    """
    docs = _docs(2)
    row_specs = {
        "doc-0": {"has_doc": "Sim", "doc__part_a": "A", "doc__part_b": "B"},
        "doc-1": {"has_doc": "Não", "doc__part_a": "inventado"},
    }
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(
        _project_row(pydantic_fields=CONDITIONAL_NESTED_FIELDS),
        docs,
    )

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    model_fields = dataframeit_calls[0]["model_fields"]
    answer_fields = {f for f in model_fields if not f.endswith("_justification")}
    assert answer_fields == {"has_doc", "doc__part_a", "doc__part_b"}
    by_doc = {r["document_id"]: r for r in _published_responses(sb)}
    assert by_doc["doc-0"]["answers"] == {
        "has_doc": "Sim",
        "doc": {"part_a": "A", "part_b": "B"},
    }
    assert by_doc["doc-1"]["answers"] == {"has_doc": "Não"}


def test_run_llm_publishes_each_response_atomically_without_bulk_update(monkeypatch):
    docs = _docs(1)
    row_specs = {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert sb.table("responses").update_calls == []
    assert sb.table("responses").insert_calls == []
    assert [name for name, _params in sb.rpc_calls].count(
        "publish_latest_llm_response"
    ) == 1
    assert _published_responses(sb)[0]["document_id"] == "doc-0"


def test_run_llm_completes_empty_run_without_calling_dataframeit(monkeypatch):
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(), [])

    _run_llm_sync(monkeypatch, sb, row_specs={}, dataframeit_calls=dataframeit_calls)

    assert _jobs[JOB_ID]["status"] == "completed"
    assert _jobs[JOB_ID]["total"] == 0
    assert dataframeit_calls == []
    assert _published_responses(sb) == []
    completion = _last_update_where(sb.table("llm_runs"), status="completed")
    assert completion is not None
    assert completion["progress"] == 0
    assert completion["total"] == 0


def test_run_llm_skips_excluded_documents(monkeypatch):
    """Guarda o filtro `.is_("excluded_at", "null")` em run_llm — bug
    histórico documentado em llm_runner.py: o backend não filtrava docs
    arquivados, recriando respostas LLM neles. O fake precisa aplicar esse
    filtro de verdade (ver _FakeQuery._matches); senão este teste passaria
    mesmo com o filtro quebrado.
    """
    docs = _docs(2)
    docs.append(
        {
            "id": "doc-archived",
            "project_id": PROJECT_ID,
            "text": "texto arquivado",
            "title": "Doc arquivado",
            "external_id": None,
            "excluded_at": "2026-01-01T00:00:00Z",
        }
    )
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    inserts = _published_responses(sb)
    assert {row["document_id"] for row in inserts} == {"doc-0", "doc-1"}


def test_run_llm_skips_documents_pending_exclusion(monkeypatch):
    """Guarda o filtro `.is_("exclusion_pending_at", "null")` em run_llm.

    Par de test_run_llm_skips_excluded_documents, que guarda o mesmo
    padrão para `excluded_at`. Documento com pedido de exclusão pendente
    está fora de escopo em toda a interface, e a run não pode processá-lo.

    Como em `excluded_at`, o filtro precisa ser aplicado de verdade pelo
    _FakeQuery (ver _FakeQuery._matches); sem isso o teste passaria com o
    filtro quebrado.
    """
    docs = _docs(2)
    docs.append(
        {
            "id": "doc-pending-exclusion",
            "project_id": PROJECT_ID,
            "text": "texto em revisão de escopo",
            "title": "Doc com exclusão pendente",
            "external_id": None,
            "excluded_at": None,
            "exclusion_pending_at": "2026-08-06T14:47:34Z",
        }
    )
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    inserts = _published_responses(sb)
    assert {row["document_id"] for row in inserts} == {"doc-0", "doc-1"}


def _scanned_pdf(doc_id: str) -> dict:
    return {
        "id": doc_id,
        "project_id": PROJECT_ID,
        "text": "",
        "title": "PDF escaneado",
        "external_id": None,
    }


def test_run_llm_le_o_texto_do_pdf_e_pula_o_pdf_sem_texto_dizendo_por_que(monkeypatch):
    docs = [*_docs(2), _scanned_pdf("doc-escaneado")]
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    assert _jobs[JOB_ID]["total"] == 2
    assert {r["document_id"] for r in _published_responses(sb)} == {"doc-0", "doc-1"}
    completion = _last_update_where(sb.table("llm_runs"), status="completed")
    assert completion is not None
    assert (
        completion["error_message"]
        == "1 documento(s) sem texto ficaram fora da execução: o LLM não tem como lê-los."
    )


def test_run_llm_so_com_pdf_sem_texto_termina_sem_chamar_o_llm(monkeypatch):
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(), [_scanned_pdf("doc-escaneado")])

    _run_llm_sync(monkeypatch, sb, row_specs={}, dataframeit_calls=dataframeit_calls)

    assert dataframeit_calls == []
    assert _published_responses(sb) == []
    assert _jobs[JOB_ID]["skipped_without_text"] == 1
    completion = _last_update_where(sb.table("llm_runs"), status="completed")
    assert completion is not None
    assert "1 documento(s) sem texto" in completion["error_message"]


def test_run_llm_partial_run_does_not_fail(monkeypatch):
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    # doc-0 só recebe 1 de 3 campos -> coverage 0.33 < 0.5 (partial_coverage_threshold)
    row_specs["doc-0"] = {"campo_a": "a"}
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "completed"
    assert _jobs[JOB_ID]["processed_partial"] == 1
    assert _jobs[JOB_ID]["processed_complete"] == 3
    assert _jobs[JOB_ID]["processed_empty"] == 0

    inserts = _published_responses(sb)
    assert len(inserts) == 4
    partial_row = next(row for row in inserts if row["document_id"] == "doc-0")
    assert partial_row["is_partial"] is True
    assert (
        partial_row["is_latest"] is False
    )  # respostas parciais nascem is_latest=false

    completion = _last_update_where(sb.table("llm_runs"), status="completed")
    assert completion is not None
    assert "Warnings (1 doc(s))" in completion["error_message"]


def test_run_llm_metade_respondida_nao_e_completa(monkeypatch):
    """Achado 19: 2 de 4 perguntas passa do limite, mas não é resposta completa.

    A condicional que se aplica e veio sem valor conta como falta, e o texto em
    branco também; a que não se aplica (doc-1) fica fora da conta.
    """
    fields = [
        _field("tipo", "Tipo", type="single", options=["A", "B"]),
        _field("nome", "Nome"),
        _field("obs", "Observação"),
        _field("motivo", "Motivo", condition={"field": "tipo", "equals": "A"}),
    ]
    sb = _build_supabase(_project_row(pydantic_fields=fields), _docs(2))

    _run_llm_sync(
        monkeypatch,
        sb,
        {
            "doc-0": {"tipo": "A", "nome": "n", "obs": " "},
            "doc-1": {"tipo": "B", "nome": "n", "obs": "o"},
        },
    )

    state = _jobs[JOB_ID]
    assert state["status"] == "completed"
    assert (state["processed_complete"], state["processed_partial"]) == (1, 1)
    por_doc = {row["document_id"]: row for row in _published_responses(sb)}
    # O limite que tira a resposta da Comparação não mudou.
    assert por_doc["doc-0"]["is_partial"] is False
    assert por_doc["doc-0"]["is_latest"] is True
    assert (
        por_doc["doc-0"]["llm_error"]
        == "cobertura incompleta (2/4); sem resposta: motivo, obs"
    )
    assert por_doc["doc-1"]["llm_error"] is None
    completion = _last_update_where(sb.table("llm_runs"), status="completed")
    assert completion is not None
    assert completion["error_message"] == (
        "Cobertura: 5 de 7 respostas esperadas, somando os documentos. Sem resposta: motivo (1 documento), obs (1 documento)."
    )


@pytest.mark.parametrize(
    ("over", "value", "answered"),
    [
        ({}, "", False),
        ({"required": False}, "", None),
        ({"required": False}, "x", True),
        ({"subfields": [_AUTOR, _REU]}, {"autor": "a", "reu": " "}, True),
        ({"subfields": [_AUTOR, _REU]}, {"autor": "", "reu": "r"}, False),
        (
            {"subfields": [_AUTOR, _REU], "subfield_rule": "at_least_one"},
            {"autor": "", "reu": "r"},
            True,
        ),
    ],
)
def test_run_llm_cobertura_segue_a_regua_da_codificacao(
    monkeypatch, over, value, answered
):
    """`answered=None`: a opcional em branco não entra na conta."""
    fields = [_field("fixo", "Fixo"), _field("q", "Q", **over)]
    row = {f"q__{k}": v for k, v in value.items()} if over.get("subfields") else None
    sb = _build_supabase(_project_row(pydantic_fields=fields), _docs(1))

    _run_llm_sync(monkeypatch, sb, {"doc-0": {"fixo": "f", **(row or {"q": value})}})

    state = _jobs[JOB_ID]
    assert state["questions_expected"] == (1 if answered is None else 2)
    assert dict(state["questions_missing"]) == ({"q": 1} if answered is False else {})


def test_run_llm_compromised_run_raises_runtime_error(monkeypatch):
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    # 2 de 4 docs com cobertura baixa -> partial_ratio 0.5 >= run_failure_threshold (0.3)
    row_specs["doc-0"] = {"campo_a": "a"}
    row_specs["doc-1"] = {"campo_a": "a"}
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _jobs[JOB_ID]["status"] == "error"
    assert _jobs[JOB_ID]["error_type"] == "RuntimeError"
    assert "Run comprometida" in _jobs[JOB_ID]["errors"][0]

    # As respostas já foram publicadas (com is_latest=false) ANTES do raise —
    # o RuntimeError só marca a run como erro, não desfaz o que já foi salvo.
    inserts = _published_responses(sb)
    assert len(inserts) == 4

    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "Run comprometida" in error_update["error_message"]


# Publicação resiliente a falha de linha. A régua que separa falha de linha de
# falha de run é por exclusão: aborta P0R01 e o que não for APIError; tolera
# APIError com qualquer outro code. Ver _ROUND_CHANGED_SQLSTATE no llm_runner.

_UNIQUE_VIOLATION = (
    "duplicate key value violates unique constraint "
    '"responses_one_latest_llm_per_document"'
)


def test_run_llm_publish_failure_in_one_row_does_not_abort_the_others(monkeypatch):
    """O caso de 27/08: uma linha recusada pelo banco não derruba a run.

    Antes desta guarda a run morria no doc-1 e os dois documentos seguintes
    nunca eram tentados, com o custo do LLM de todos eles já pago.
    """
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={
            "publish_latest_llm_response": _failing_publish(
                {"doc-1": _api_error("23505", _UNIQUE_VIOLATION)}
            )
        },
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    # As demais linhas ficaram gravadas: é o que este nó entrega.
    assert _published_doc_ids(sb) == ["doc-0", "doc-2", "doc-3"]

    # Tolerância zero: a run termina, mas reprova. Linha que não publicou é
    # dado perdido, mais grave que resposta parcial, que ao menos foi gravada.
    assert _jobs[JOB_ID]["status"] == "error"
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "doc-1" in error_update["error_message"]
    assert "responses_one_latest_llm_per_document" in error_update["error_message"]
    # A mensagem do banco chega legível, não como o repr do dict cru que
    # str(APIError) devolve.
    assert "{'message'" not in error_update["error_message"]


def test_run_llm_stale_round_from_the_database_aborts_the_whole_run(monkeypatch):
    """P0R01 invalida a run inteira, não a linha: nada depois dele é tentado.

    Guard contra afrouxar a régua. Ele passaria com o código anterior a este
    nó, em que tudo abortava — o que o prova é a mutação da cláusula de
    re-raise, não a execução da suíte.
    """
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={
            "publish_latest_llm_response": _failing_publish(
                {
                    "doc-1": _api_error(
                        "P0R01", "LLM response round is no longer current"
                    )
                }
            )
        },
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    # doc-2 e doc-3 nunca foram TENTADOS: é isso que distingue abortar de
    # tolerar. A contagem de publicações sozinha não testemunha isso — ela
    # seria idêntica se as três tivessem sido tentadas e recusadas —, então
    # quem responde é rpc_attempts.
    assert _published_doc_ids(sb) == ["doc-0"]
    assert _attempted_doc_ids(sb) == ["doc-0", "doc-1"]
    assert _jobs[JOB_ID]["status"] == "error"
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "P0R01" in error_update["error_message"]


def test_run_llm_treats_non_sqlstate_code_as_a_row_failure(monkeypatch):
    """502 no lugar do SQLSTATE cai no ramo de falha de linha, e formata.

    Quando o corpo da resposta não é JSON parseável,
    generate_default_error_message preenche `code` com o status HTTP — um int.
    Este teste fixa o comportamento observável: a linha falha, as demais
    publicam e a mensagem sai montada. Ele NÃO protege a normalização com
    `str()` na comparação, que é indistinguível por teste (nenhum int iguala
    uma str); o que morde ali é o unitário de _describe_postgrest_error.
    """
    docs = _docs(3)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={
            "publish_latest_llm_response": _failing_publish(
                {"doc-1": _api_error(502, "JSON could not be generated")}
            )
        },
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _published_doc_ids(sb) == ["doc-0", "doc-2"]
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "doc-1" in error_update["error_message"]


def test_run_llm_stops_after_consecutive_publish_failures(monkeypatch):
    """Falha sistêmica aborta cedo em vez de pagar N round-trips condenados.

    RLS negada, pool esgotado e gateway fora falham nas N linhas iguais. Sem o
    corte, resiliência vira insistência e o relatório final é N cópias da mesma
    mensagem em vez de um diagnóstico.
    """
    docs = _docs(9)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    falhas = {
        f"doc-{i}": _api_error("42501", "new row violates row-level security policy")
        for i in range(1, 9)
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={"publish_latest_llm_response": _failing_publish(falhas)},
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    # doc-0 publica; doc-1..doc-5 falham e o corte para no quinto consecutivo.
    # doc-6 em diante nunca são tentados.
    assert _published_doc_ids(sb) == ["doc-0"]
    # Comparar a lista de tentativas como conjunto, e não por substring: "doc-1"
    # casa dentro de "doc-10" e a asserção passaria por acidente numa run maior.
    assert _attempted_doc_ids(sb) == [f"doc-{i}" for i in range(6)]
    assert _jobs[JOB_ID]["status"] == "error"
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    # A mensagem se declara corte, e com o número da sequência, não do total.
    assert "5 falhas seguidas" in error_update["error_message"]
    assert "não chegaram a ser tentados" in error_update["error_message"]


def test_run_llm_publish_failure_keeps_the_partial_coverage_diagnosis(monkeypatch):
    """Falha de publicação não apaga o diagnóstico de cobertura do LLM.

    partial_warnings só alcançam error_message pelo caminho completed, via
    _persist_run_completion. Sem a cauda, uma run que falhou ao publicar
    perderia a informação de que o LLM também respondeu mal.
    """
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    row_specs["doc-3"] = {"campo_a": "a"}  # cobertura 0.33, abaixo do limiar
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={
            "publish_latest_llm_response": _failing_publish(
                {"doc-1": _api_error("23505", _UNIQUE_VIOLATION)}
            )
        },
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "doc-1" in error_update["error_message"]
    assert "cobertura parcial" in error_update["error_message"]


def test_run_llm_falhas_intercaladas_nao_disparam_o_corte(monkeypatch):
    """O corte é por falhas SEGUIDAS, e sucesso no meio zera a contagem.

    Sem este teste a palavra "consecutivas" na constante não é exercitada:
    remover o `consecutive_failures = 0` do caminho de sucesso, ou trocar o
    gatilho pelo total acumulado, passaria despercebido. Aqui há 6 falhas, mais
    que o limiar de 5, e nenhuma sequência maior que 1 — o laço tem de ir até o
    fim e publicar todos os pares.
    """
    docs = _docs(12)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    impares = {
        f"doc-{i}": _api_error("23505", _UNIQUE_VIOLATION) for i in range(1, 12, 2)
    }
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={"publish_latest_llm_response": _failing_publish(impares)},
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    # sorted: os documentos chegam em ordem de id (issue #693), e "doc-10"
    # vem antes de "doc-2"; a ordem não é o que este teste guarda.
    assert sorted(_published_doc_ids(sb)) == sorted(f"doc-{i}" for i in range(0, 12, 2))
    # Toda linha foi tentada: o corte não disparou em momento nenhum.
    assert len(_attempted_doc_ids(sb)) == 12
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "6 doc(s)" in error_update["error_message"]
    assert "seguidas" not in error_update["error_message"]


def test_run_llm_falha_de_publicacao_vence_a_run_comprometida(monkeypatch):
    """Quando as duas guardas disparam, a mensagem é a da publicação.

    A ordem é justificada no docstring de _raise_if_publish_failed: a mensagem
    da run comprometida afirma que as respostas foram gravadas com
    is_latest=false, o que é falso para linha que nunca chegou ao banco. Sem
    este teste, inverter as duas chamadas não quebra nada.
    """
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    # 2 de 4 parciais: ratio 0.5, acima do run_failure_threshold de 0.3.
    row_specs["doc-2"] = {"campo_a": "a"}
    row_specs["doc-3"] = {"campo_a": "a"}
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={
            "publish_latest_llm_response": _failing_publish(
                {"doc-1": _api_error("23505", _UNIQUE_VIOLATION)}
            )
        },
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert error_update["error_message"].startswith("Publicação falhou")
    assert "Run comprometida" not in error_update["error_message"]
    # E o diagnóstico de cobertura não se perde: vai na cauda.
    assert "cobertura parcial" in error_update["error_message"]


def test_run_llm_falha_em_todas_as_linhas_abaixo_do_limiar(monkeypatch):
    """Run curta em que tudo falha: nada publica e o corte não mascara nada.

    Com 3 documentos o limiar de 5 nunca é alcançado, então este é o caminho
    sem corte, com publish_failures cobrindo o laço inteiro.
    """
    docs = _docs(3)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    todas = {f"doc-{i}": _api_error("42501", "rls") for i in range(3)}
    sb = _build_supabase(
        _project_row(),
        docs,
        rpc_errors={"publish_latest_llm_response": _failing_publish(todas)},
    )

    _run_llm_sync(monkeypatch, sb, row_specs)

    assert _published_doc_ids(sb) == []
    assert len(_attempted_doc_ids(sb)) == 3
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "3 doc(s)" in error_update["error_message"]
    assert "seguidas" not in error_update["error_message"]


# Erro determinístico de configuração: o provider recusa o modelo em toda
# linha. Texto copiado do incidente que motivou o canário (gemini-3-flash, um
# ID que nunca existiu na API).
_MODEL_NOT_FOUND = (
    "[Erro não-recuperável] ChatGoogleGenerativeAIError: Error calling model "
    "'gemini-3-flash' (NOT_FOUND): 404 NOT_FOUND. models/gemini-3-flash is not "
    "found for API version v1beta"
)
# Falha passageira que o dataframeit já tentou de novo e desistiu. Casa
# explicitamente com RECOVERABLE_ERRORS ('ResourceExhausted', '429'), e é esse
# casamento — não o prefixo — que a distingue da recusa de schema em
# _SCHEMA_RECUSADO, que carrega o mesmo prefixo e não casa com lista nenhuma.
_RATE_LIMIT_EXHAUSTED = (
    "[Falhou após 3 tentativa(s)] ResourceExhausted: 429 rate limit exceeded"
)


def test_run_llm_canary_aborts_before_publishing_when_provider_rejects_model(
    monkeypatch,
):
    # 26 documentos: a escala do incidente real, em que as 26 chamadas foram
    # gastas e 26 respostas vazias publicadas antes de alguém perceber o 404.
    docs = _docs(26)
    row_specs = {doc["id"]: {} for doc in docs}
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(llm_model="gemini-3-flash"), docs)

    # `error_always`, e não `errors` por documento: um modelo inexistente
    # falha para qualquer texto, inclusive o texto trivial que o canário usa
    # para sondar. Com o erro amarrado aos ids dos documentos, a sonda passaria
    # e o teste mediria o oposto do que promete.
    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_calls=dataframeit_calls,
        dataframeit_error_always=_MODEL_NOT_FOUND,
    )

    assert _jobs[JOB_ID]["status"] == "error"
    assert _jobs[JOB_ID]["error_type"] == "RuntimeError"
    message = _jobs[JOB_ID]["errors"][0]
    # A mensagem tem de nomear o modelo: o diagnóstico antigo falava em
    # cobertura baixa e mandava o usuário procurar defeito no schema.
    assert "google/gemini-3-flash" in message
    assert "404 NOT_FOUND" in message
    assert "Run comprometida" not in message

    # O que a guarda existe para evitar: o abort acontece com um documento
    # gasto, não com 26. As chamadas extras são as sondas de texto trivial —
    # nenhuma delas carrega documento do projeto.
    doc_calls = [
        call["document_ids"]
        for call in dataframeit_calls
        if any(str(i).startswith("doc-") for i in call["document_ids"])
    ]
    assert doc_calls == [["doc-0"]]
    assert _published_responses(sb) == []

    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert "404 NOT_FOUND" in error_update["error_message"]


def test_run_llm_canary_lets_recoverable_error_reach_the_statistical_path(
    monkeypatch,
):
    # Mesma forma do teste acima — todo documento falhando já no canário — mas
    # com erro recuperável. É o discriminante: uma guarda que abortasse em
    # qualquer falha do primeiro documento passaria no teste anterior e
    # quebraria aqui, matando a run inteira por azar pontual.
    #
    # `error_always` é a forma fiel: rate limit não escolhe documento, e falha
    # na sonda de texto trivial exatamente como falha na chamada real. Amarrar
    # o erro aos ids faria a sonda passar e o teste mediria outra coisa — é a
    # porta de `_is_transient` que precisa segurar aqui, não a sonda.
    docs = _docs(4)
    row_specs = {doc["id"]: {} for doc in docs}
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            # Sem justificativas: o teste compara o conjunto de campos do schema.
            llm_kwargs={"include_justifications": False}
        ),
        docs,
    )

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_calls=dataframeit_calls,
        dataframeit_error_always=_RATE_LIMIT_EXHAUSTED,
    )

    # Todas as batches rodaram e as respostas foram publicadas (parciais, com
    # is_latest=false) — só então o caminho estatístico reprovou a run. E
    # nenhuma divisão foi tentada: o schema nunca foi a variável.
    assert _doc_batches(dataframeit_calls) == [
        ["doc-0"],
        ["doc-1", "doc-2", "doc-3"],
    ]
    assert all(
        call["model_fields"] == {"campo_a", "campo_b", "campo_c"}
        for call in dataframeit_calls
    )
    assert len(_published_responses(sb)) == 4
    assert _jobs[JOB_ID]["status"] == "error"
    assert "Run comprometida" in _jobs[JOB_ID]["errors"][0]


def _doc_batches(calls: list[dict]) -> list[list[str]]:
    """Só as chamadas que carregam documento do projeto, na ordem.

    As sondas de texto trivial também passam pelo fake; separá-las é o que
    permite afirmar quantos documentos a run gastou.
    """
    return [
        call["document_ids"]
        for call in calls
        if any(str(i).startswith("doc-") for i in call["document_ids"])
    ]


def _campos_por_lote(calls: list[dict], doc_id: str) -> list[set[str]]:
    """Os conjuntos de campos pedidos nas chamadas que levaram `doc_id`."""
    return [call["model_fields"] for call in calls if doc_id in call["document_ids"]]


def test_run_llm_divide_o_schema_quando_o_provider_recusa_o_modelo_inteiro(
    monkeypatch,
):
    # Forma do incidente de 2026-08-13: o schema com justificativas dobra de
    # tamanho e o provider recusa o modelo inteiro, sem dizer por quê. Aqui
    # são 4 campos + 4 justificativas = 8, com o provider aceitando no máximo
    # 4 — o que obriga a partir em dois lotes de 2 campos e 2 justificativas.
    docs = _docs(3)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
    )

    _run_llm_sync(
        monkeypatch, sb, row_specs, dataframeit_calls=calls, max_schema_fields=4
    )

    # A run completa: dividir é transparente para quem só olha o resultado.
    assert _jobs[JOB_ID]["status"] == "completed"
    respostas = _published_responses(sb)
    assert len(respostas) == 3

    # E entrega o schema INTEIRO. Sem a fusão dos frames, cada documento
    # sairia só com os campos do último lote — uma resposta parcial que a via
    # estatística reprovaria, e o motivo verdadeiro ficaria invisível.
    for r in respostas:
        assert set(r["answers"]) == set(campos)

    lotes = _campos_por_lote(calls, "doc-0")
    # A primeira chamada é o modelo inteiro: schema que já cabe não paga
    # nada, e só quando ele é recusado é que a bisseção começa.
    assert lotes[0] == set(todos)
    aceitos = [lote for lote in lotes[1:] if len(lote) <= 4]
    assert len(aceitos) == 2
    assert set().union(*aceitos) == set(todos)


def test_run_llm_mantem_cada_justificativa_no_lote_do_campo_que_ela_justifica(
    monkeypatch,
):
    # Invariante semântica, não cosmética: separados, o modelo produziria a
    # justificativa numa chamada em que a resposta correspondente não foi
    # decidida — justificaria uma resposta que ele não deu. Um split ingênuo
    # por índice quebra isto, e é a regressão silenciosa mais provável aqui.
    docs = _docs(1)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
    )

    # Limite de 2 força o lote mínimo — um campo e a justificativa dele.
    _run_llm_sync(
        monkeypatch, sb, row_specs, dataframeit_calls=calls, max_schema_fields=2
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    lotes = [lote for lote in _campos_por_lote(calls, "doc-0") if len(lote) <= 2]
    assert len(lotes) == 4
    for lote in lotes:
        for nome in lote:
            if nome.endswith("_justification"):
                assert nome.removesuffix("_justification") in lote


def test_run_llm_nao_divide_quando_o_erro_e_do_documento(monkeypatch):
    # O discriminante que faltava: erro que falha NAQUELE documento e passa em
    # qualquer outro texto não é configuração. A tupla de strings não
    # distingue os dois casos — a sonda com texto trivial distingue.
    docs = _docs(4)
    row_specs = {doc["id"]: {} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            # Sem justificativas: o teste compara o conjunto de campos do schema.
            llm_kwargs={"include_justifications": False}
        ),
        docs,
    )

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_calls=calls,
        # Casa com NON_RECOVERABLE_ERRORS ('BadRequestError'), então o critério
        # antigo mataria a run inteira por um documento só.
        dataframeit_errors={
            "doc-0": "[Erro não-recuperável] BadRequestError: 400 context length exceeded"
        },
    )

    # Nenhuma divisão: os campos pedidos são sempre o schema inteiro.
    assert all(
        lote == {"campo_a", "campo_b", "campo_c"}
        for lote in _campos_por_lote(calls, "doc-0")
    )
    # E a run seguiu até o fim, deixando a via estatística julgar.
    assert _doc_batches(calls) == [["doc-0"], ["doc-1", "doc-2", "doc-3"]]
    assert len(_published_responses(sb)) == 4


def test_run_llm_aborta_quando_nem_um_campo_sozinho_e_aceito(monkeypatch):
    # Piso da bisseção. Se o provider recusa até o lote de um campo, o
    # problema não é tamanho e continuar partindo seria laço infinito.
    docs = _docs(3)
    row_specs = {doc["id"]: {} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_calls=calls,
        max_schema_fields=0,
    )

    assert _jobs[JOB_ID]["status"] == "error"
    assert _published_responses(sb) == []
    erro = _jobs[JOB_ID]["errors"][0]
    assert "INVALID_ARGUMENT" in erro
    assert _doc_batches(calls) == [["doc-0"]]
    # A unidade do piso é o GRUPO (campo + justificativa, ou aninhado com os
    # subcampos), não o campo: dizer "um único campo" mandaria o usuário
    # procurar um schema de um campo que a bisseção nunca chega a pedir.
    assert "um único grupo de campos" in erro
    # E a dica que a #691 dava continua chegando: recusar até o menor pedido
    # possível é como um modelo inexistente ou uma chave inválida se
    # manifestam, e a bisseção não pode custar ao usuário essa orientação.
    assert "Confira o nome do modelo e a chave de API" in erro


def _sondas(calls: list[dict]) -> list[set[str]]:
    """Os campos pedidos em cada sonda de texto trivial, na ordem."""
    return [
        call["model_fields"]
        for call in calls
        if call["document_ids"] == [_PROBE_DOC_ID]
    ]


def test_run_llm_refaz_o_canario_de_verdade_depois_de_dividir(monkeypatch):
    # O documento do canário é processado ANTES de a divisão ser conhecida,
    # então a run precisa refazê-lo com os lotes novos. O dataframeit grava
    # as colunas no frame que recebe e, num frame que já as tenha, devolve
    # sem chamar o provider — se o refazer reaproveitar o frame do canário,
    # este documento sai vazio.
    #
    # São 5 documentos de propósito: com 1 perdido em 5, a cobertura baixa
    # fica em 0,2, abaixo do run_failure_threshold de 0,3. A run reporta
    # "completed" e o documento some sem ninguém ser avisado — que é
    # exatamente a forma do dano em produção (1 em 26).
    docs = _docs(5)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs}
    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
    )

    _run_llm_sync(monkeypatch, sb, row_specs, max_schema_fields=4)

    assert _jobs[JOB_ID]["status"] == "completed"
    por_doc = {r["document_id"]: r for r in _published_responses(sb)}
    assert set(por_doc) == {d["id"] for d in docs}
    # A asserção que importa é sobre o documento do canário, não sobre a
    # média: os outros quatro nunca passaram pelo caminho do refazer.
    assert set(por_doc["doc-0"]["answers"]) == set(campos)


def test_run_llm_sucesso_apos_retry_no_canario_nao_dispara_divisao(monkeypatch):
    # O dataframeit escreve "Sucesso após N retry(s)" em `_error_details`
    # mantendo o status 'processed'. Quem lê só a mensagem toma um documento
    # bem-sucedido por uma recusa de schema — e, no canário, um único retry
    # (banal sob rate limit do Gemini) bastaria para dividir um schema que
    # cabe, dobrando o custo da run inteira.
    docs = _docs(3)
    campos = ["campo_a", "campo_b", "campo_c"]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in campos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            # Sem justificativas: o teste compara o conjunto de campos do schema.
            llm_kwargs={"include_justifications": False}
        ),
        docs,
    )

    _run_llm_sync(
        monkeypatch, sb, row_specs, dataframeit_calls=calls, retry_success=True
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    # Nenhuma sonda: o canário não foi lido como falha, então não houve o que
    # discriminar. Contar sondas é o discriminante — o resultado final é o
    # mesmo com ou sem a divisão espúria, só o custo muda.
    assert _sondas(calls) == []
    assert all(lote == set(campos) for lote in _campos_por_lote(calls, "doc-0"))


def test_run_llm_sucesso_apos_retry_fica_fora_dos_erros_do_provider(monkeypatch):
    # Mesma confusão, agora na mensagem da run comprometida: os documentos que
    # só passaram por retry apareciam como `doc=doc-N: Sucesso após 1 retry(s)`
    # sob "Erros do provider", ao lado (ou no lugar) dos erros de verdade.
    docs = _docs(4)
    row_specs = {
        d["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for d in docs
    }
    # doc-0 e doc-1 com cobertura baixa já comprometem a run (2/4 >= 0.3), e
    # a mensagem lista os erros do provider. O doc-3 falha de verdade: o erro
    # dele precisa continuar lá e no llm_error; os sucessos com retry, não.
    row_specs["doc-0"] = {"campo_a": "a"}
    row_specs["doc-1"] = {"campo_a": "a"}
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_errors={"doc-3": "[Erro não-recuperável] BadRequestError: 400"},
        retry_success=True,
    )

    assert _jobs[JOB_ID]["status"] == "error"
    message = _jobs[JOB_ID]["errors"][0]
    assert "Run comprometida" in message
    assert "Erros do provider: doc=doc-3: [Erro não-recuperável]" in message
    assert "Sucesso após" not in message

    por_doc = {r["document_id"]: r for r in _published_responses(sb)}
    assert por_doc["doc-2"]["llm_error"] is None
    assert por_doc["doc-0"]["llm_error"].startswith("cobertura baixa")
    assert por_doc["doc-3"]["llm_error"].startswith(
        "dataframeit: [Erro não-recuperável]"
    )


def test_run_llm_sucesso_apos_retry_na_sonda_nao_conta_como_recusa(monkeypatch):
    # Mesma confusão, agora na sonda: aqui ela é pior, porque "Sucesso após 1
    # retry(s)" não casa com RECOVERABLE_ERRORS e portanto nem a porta de
    # transitório o barra. A bisseção leria "não cabe" a cada nível e mataria
    # no piso uma run que o provider nunca recusou.
    #
    # Cinco documentos porque o canário falha de verdade aqui: 1 perdido em 5
    # fica abaixo do run_failure_threshold, então a run só termina em "error"
    # se a sonda for mal lida — que é justamente o que se quer medir.
    docs = _docs(5)
    campos = ["campo_a", "campo_b", "campo_c"]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in campos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            # Sem justificativas: o teste compara o conjunto de campos do schema.
            llm_kwargs={"include_justifications": False}
        ),
        docs,
    )

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_calls=calls,
        # O canário falha de verdade (erro daquele documento), então a sonda
        # é consultada; ela responde com sucesso-após-retry.
        dataframeit_errors={"doc-0": "[Erro não-recuperável] BadRequestError: 400"},
        retry_success=True,
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    # Uma sonda só, e ela encerrou a questão: o schema inteiro passou.
    assert _sondas(calls) == [set(campos)]
    assert len(_published_responses(sb)) == 5


def test_run_llm_sonda_transitoria_no_meio_da_bissecao_nao_vira_veredito(
    monkeypatch,
):
    # A bisseção dispara sondas em sequência logo depois de parallel_requests
    # chamadas — é ali que um 429 é mais provável. Sem distinguir "não cabe"
    # de "não deu para perguntar", o rate limit vira veredito sobre o schema:
    # a recursão desce até o piso e aborta a run com uma mensagem que culpa o
    # tamanho do pedido.
    docs = _docs(3)
    campos = ["campo_a", "campo_b", "campo_c"]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in campos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(_project_row(), docs)

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs,
        dataframeit_calls=calls,
        dataframeit_error_always=_SCHEMA_RECUSADO,
        # 1ª sonda: o modelo inteiro é recusado, a bisseção começa.
        # 2ª sonda: 429 no meio do caminho.
        probe_errors=[
            _SCHEMA_RECUSADO,
            "[Falhou após 3 tentativa(s)] ResourceExhausted: 429 quota",
        ],
    )

    erro = _jobs[JOB_ID]["errors"][0]
    # A run termina denunciando o erro que o provider de fato deu, e não
    # inventando um veredito sobre o schema a partir de um rate limit.
    assert "INVALID_ARGUMENT" in erro
    assert "um único grupo de campos" not in erro
    # E parou de martelar o provider: duas sondas, não a árvore inteira.
    assert len(_sondas(calls)) == 2


def test_run_llm_pergunta_pelo_schema_inteiro_uma_vez_so(monkeypatch):
    # A sonda de entrada e a primeira pergunta da bisseção são a mesma:
    # "o modelo inteiro cabe?". Fazê-las separadamente custava uma chamada
    # paga ao provider em toda decisão de divisão.
    docs = _docs(1)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    row_specs = {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs}
    calls: list[dict] = []
    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
    )

    _run_llm_sync(
        monkeypatch, sb, row_specs, dataframeit_calls=calls, max_schema_fields=4
    )

    sondas = _sondas(calls)
    assert [len(s) for s in sondas] == [8, 4, 4]
    assert sondas[0] == set(todos)


def test_run_llm_marca_o_documento_quando_um_dos_lotes_falha(monkeypatch):
    # Fusão dos frames: um lote que erra sozinho não pode desaparecer. Sem a
    # regra "erro em qualquer lote marca a linha", o documento sairia como
    # resposta parcial silenciosa e o erro do provider nunca chegaria ao
    # usuário.
    import pandas as pd

    from services.llm_runner import _merge_chunk_frames

    a = pd.DataFrame(
        [
            {
                "id": "doc-0",
                "campo_a": "x",
                "_dataframeit_status": "processed",
                "_error_details": None,
            }
        ]
    )
    b = pd.DataFrame(
        [
            {
                "id": "doc-0",
                "campo_b": None,
                "_dataframeit_status": "error",
                "_error_details": "boom",
            }
        ]
    )

    merged = _merge_chunk_frames([a, b])
    linha = merged.iloc[0]
    assert linha["campo_a"] == "x"
    assert "campo_b" in merged.columns
    assert linha["_dataframeit_status"] == "error"
    assert "boom" in linha["_error_details"]


def test_run_llm_unhandled_exception_is_persisted(monkeypatch):
    sb = _build_supabase(_project_row(), _docs(2), documents_error=ValueError("boom"))

    _run_llm_sync(monkeypatch, sb, row_specs={})

    assert _jobs[JOB_ID]["status"] == "error"
    assert _jobs[JOB_ID]["error_type"] == "ValueError"
    assert _jobs[JOB_ID]["errors"] == ["boom"]

    # Falhou antes de qualquer processamento: nenhuma resposta foi inserida.
    assert _published_responses(sb) == []

    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert error_update["error_message"] == "boom"


def test_run_llm_asks_justifications_when_the_key_is_absent(monkeypatch):
    # Chave ausente é "ligado" no DEFAULT da coluna, na higienização do
    # frontend e no Switch da tela; o runner tem de concordar, senão a tela
    # mostra justificativas ligadas e a run sai sem elas.
    docs = _docs(1)
    row_specs = {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(llm_kwargs={}), docs)

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    assert "campo_a_justification" in dataframeit_calls[0]["model_fields"]


def test_run_llm_skips_justifications_when_explicitly_disabled(monkeypatch):
    docs = _docs(1)
    row_specs = {"doc-0": {"campo_a": "a", "campo_b": "b", "campo_c": "c"}}
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(
        _project_row(llm_kwargs={"include_justifications": False}), docs
    )

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=dataframeit_calls)

    assert "campo_a_justification" not in dataframeit_calls[0]["model_fields"]


@pytest.mark.parametrize(
    ("column", "value"),
    [
        ("llm_provider", None),
        ("llm_provider", ""),
        ("llm_model", None),
        ("llm_model", ""),
    ],
)
def test_run_llm_recusa_provider_ou_modelo_vazio_antes_de_chamar(
    monkeypatch, column, value
):
    """Issue #827: as colunas são TEXT sem NOT NULL, e um valor vazio chegava
    ao dataframeit, que morria com erro opaco do provider. A run recusa antes
    de ler documentos, com mensagem que nomeia a coluna."""
    docs = _docs(2)
    dataframeit_calls: list[dict] = []
    sb = _build_supabase(_project_row(**{column: value}), docs)

    _run_llm_sync(
        monkeypatch,
        sb,
        row_specs={d["id"]: {} for d in docs},
        dataframeit_calls=dataframeit_calls,
    )

    assert _jobs[JOB_ID]["status"] == "error"
    assert _jobs[JOB_ID]["error_type"] == "ValueError"
    assert column in _jobs[JOB_ID]["errors"][0]
    assert dataframeit_calls == []
    assert sb.table("documents").reads == []
    assert _published_responses(sb) == []
    error_update = _last_update_where(sb.table("llm_runs"), status="error")
    assert error_update is not None
    assert column in error_update["error_message"]


TARGETED_FIELDS = [
    _field("campo_a", "Campo A", target="all"),
    _field("so_humano", "Só humano", target="human_only"),
    _field("oculto", "Oculto", target="none"),
    _field("so_llm", "Só LLM", target="llm_only"),
]


def test_run_llm_nao_envia_campo_so_humano_nem_oculto(monkeypatch):
    docs = _docs(1)
    row_specs = {docs[0]["id"]: {"campo_a": "a", "so_llm": "l"}}
    sb = _build_supabase(
        _project_row(
            pydantic_fields=TARGETED_FIELDS,
        ),
        docs,
    )
    calls: list[dict] = []

    _run_llm_sync(monkeypatch, sb, row_specs, dataframeit_calls=calls)

    assert {
        name for name in calls[0]["model_fields"] if not name.endswith("_justification")
    } == {"campo_a", "so_llm"}
    assert _jobs[JOB_ID]["status"] == "completed"
    (row,) = _published_responses(sb)
    assert row["answers"] == {"campo_a": "a", "so_llm": "l"}


def test_progresso_persistido_carrega_a_fase_da_run(monkeypatch):
    # Depois de um restart do backend a rota de status lê `llm_runs`. Com a
    # fase fora do UPDATE de progresso, a linha ficava em `loading` (o valor
    # do INSERT) até o fim, e o cartão mostrava "Carregando documentos..."
    # com o progresso já andando.
    docs = _docs(3)
    sb = _build_supabase(_project_row(), docs)
    # Relógio que anda 5 s a cada leitura: desliga o throttle de 2 s.
    relogio = iter(range(0, 10_000, 5))
    monkeypatch.setattr(
        "services.llm_runner.time", SimpleNamespace(time=lambda: float(next(relogio)))
    )

    _run_llm_sync(
        monkeypatch,
        sb,
        {doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs},
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    progressos = [
        payload
        for payload in sb.table("llm_runs").update_calls
        if "heartbeat_at" in payload and "status" not in payload
    ]
    # A primeira gravação sai antes do canário, que pode levar minutos.
    assert progressos[0]["progress"] == 0
    assert {payload["phase"] for payload in progressos} == {"processing"}
    # A fase `processing` aparece como "progresso/total": sem o total na
    # linha, o fallback mostraria "2/0 documentos processados". O total é
    # constante, então sai uma vez, no snapshot, antes de qualquer progresso.
    updates = sb.table("llm_runs").update_calls
    (snapshot,) = [payload for payload in updates if "document_count" in payload]
    assert snapshot["total"] == 3
    assert updates.index(snapshot) < updates.index(progressos[0])
    assert not any("total" in payload for payload in progressos)
    filtros = [
        filters
        for _name, op, payload, filters in sb.operation_log
        if op == "update" and payload in progressos
    ]
    assert all(("eq", "status", "running") in f for f in filtros)


def test_gravacao_direta_da_fase_acerta_o_relogio_do_throttle(monkeypatch):
    # A mudança de fase grava o progresso sem esperar o throttle. Com o
    # relógio do throttle parado em zero, a primeira linha processada
    # regravava o mesmo progresso logo em seguida.
    docs = _docs(3)
    sb = _build_supabase(_project_row(), docs)
    # Relógio parado: depois da gravação direta, nenhum intervalo de 2 s passa.
    monkeypatch.setattr(
        "services.llm_runner.time", SimpleNamespace(time=lambda: 1_000.0)
    )

    _run_llm_sync(
        monkeypatch,
        sb,
        {doc["id"]: {"campo_a": "a", "campo_b": "b", "campo_c": "c"} for doc in docs},
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    progressos = [
        payload
        for payload in sb.table("llm_runs").update_calls
        if "heartbeat_at" in payload and "status" not in payload
    ]
    assert [(p["phase"], p["progress"]) for p in progressos] == [("processing", 0)]


def test_gravacao_da_fase_saving_acerta_o_relogio_do_throttle(monkeypatch):
    # Via de lotes de campos: a fase `saving` é gravada direto e as linhas são
    # publicadas em seguida. Sem acertar o relógio, a primeira delas regravava
    # o progresso que a mudança de fase tinha acabado de gravar.
    docs = _docs(4)
    campos = ["campo_a", "campo_b", "campo_c", "campo_d"]
    todos = campos + [f"{c}_justification" for c in campos]
    sb = _build_supabase(
        _project_row(
            pydantic_fields=SPLIT_FIELDS,
            llm_kwargs={"include_justifications": True},
        ),
        docs,
    )
    # O relógio só anda quando uma gravação de progresso sai, 10 s por vez: a
    # da fase `saving` encontra o throttle vencido desde a anterior, e depois
    # dela nenhum intervalo passa.
    agora = [1_000.0]
    monkeypatch.setattr(
        "services.llm_runner.time", SimpleNamespace(time=lambda: agora[0])
    )
    from services import llm_runner

    original = llm_runner._persist_run_progress
    fases: list[str] = []

    def registra(sb_, job_id, jobs_state):
        agora[0] += 10
        fases.append(jobs_state["phase"])
        return original(sb_, job_id, jobs_state)

    monkeypatch.setattr("services.llm_runner._persist_run_progress", registra)

    _run_llm_sync(
        monkeypatch,
        sb,
        {doc["id"]: {c: f"v-{c}" for c in todos} for doc in docs},
        max_schema_fields=4,
    )

    assert _jobs[JOB_ID]["status"] == "completed"
    assert fases.count("saving") == 1


def test_gravacao_de_progresso_que_falha_nao_fecha_o_throttle():
    # A gravação da fase que falha é só logada. Se ela acertasse o relógio, a
    # linha seguinte pularia a regravação e a fase ficaria para trás no banco.
    def fora(_table):
        raise RuntimeError("gateway fora")

    estado = {"phase": "processing", "progress": 0, "last_progress_persist": 0.0}

    _persist_run_progress_now(SimpleNamespace(table=fora), JOB_ID, estado)

    assert estado["last_progress_persist"] == 0.0
    sb = _build_supabase(_project_row(), [])
    _persist_run_progress_throttled(sb, JOB_ID, estado)
    (payload,) = sb.table("llm_runs").update_calls
    assert payload["phase"] == "processing"
    assert estado["last_progress_persist"] > 0.0


def test_fecho_de_erro_grava_o_progresso_que_o_throttle_segurou():
    # O canário que volta em menos de 2 s não tem o progresso gravado na hora.
    # Se a run falha logo depois, o fecho é a única gravação que resta.
    sb = _build_supabase(_project_row(), [])

    _persist_run_error(
        sb, JOB_ID, RuntimeError("falhou"), "tb", counters={"progress": 1}
    )

    (payload,) = sb.table("llm_runs").update_calls
    assert payload["status"] == "error"
    assert payload["progress"] == 1


@pytest.mark.parametrize("only_if_running", [False, True])
def test_fecho_de_erro_so_filtra_status_quando_pedido(only_if_running):
    # O CLI interrompido fecha a run com `only_if_running`: a interrupção que
    # chega depois da conclusão não pode reabrir a run como erro.
    sb = _build_supabase(_project_row(), [])

    _persist_run_error(
        sb, JOB_ID, RuntimeError("x"), "tb", only_if_running=only_if_running
    )

    ((_, operation, _, filters),) = sb.table("llm_runs").operation_log
    assert operation == "update"
    assert (("eq", "status", "running") in filters) is only_if_running


def test_progresso_sem_fase_no_estado_ainda_renova_o_heartbeat(caplog):
    # A leitura da fase ficava dentro do `try` que só loga: um estado sem a
    # chave perdia o UPDATE inteiro, e a run viva ficava sem heartbeat.
    sb = _build_supabase(_project_row(), [])

    with caplog.at_level(logging.ERROR, logger="services.llm_runner"):
        _persist_run_progress(sb, JOB_ID, {"progress": 2})

    (payload,) = sb.table("llm_runs").update_calls
    assert payload["progress"] == 2
    assert payload["heartbeat_at"]
    # Sem fase conhecida, a coluna fica como está, e o defeito vai para o log.
    assert "phase" not in payload
    assert "sem fase" in caplog.text
