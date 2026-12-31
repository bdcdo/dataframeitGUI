"""Montagem do prompt final (`_build_prompt`), que o CLI mostra em `prompt`.

`prompt_cases.json` é o contrato com a tela LLM > Configurar: o Vitest confere os
mesmos casos em `buildLlmPrompt` (frontend/src/lib/llm-prompt.ts).
"""

import inspect
import json
from pathlib import Path

import pytest
from dataframeit import core

from services.llm_runner import _build_prompt

_CASES = json.loads(
    (Path(__file__).parent / "prompt_cases.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", _CASES, ids=lambda case: case["name"])
def test_prompt_e_o_do_contrato_com_a_tela(case) -> None:
    assert _build_prompt(case["description"], case["template"]) == case["prompt"]


def test_cauda_e_a_que_o_dataframeit_poria() -> None:
    """A cauda explícita não muda o que o modelo recebe: é a da biblioteca."""
    assert r"\n\nTexto a analisar:\n{texto}" in inspect.getsource(core)
