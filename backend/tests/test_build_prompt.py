"""Montagem do prompt final (`_build_prompt`), que o CLI mostra em `prompt`."""

from services.llm_runner import _build_prompt


def test_inclui_contexto_e_instrucoes_quando_preenchidos() -> None:
    prompt = _build_prompt("  Estudo sobre liminares.  ", "Foque no dispositivo.")
    assert "## Contexto do estudo\nEstudo sobre liminares." in prompt
    assert prompt.endswith("## Instrucoes adicionais\nFoque no dispositivo.")


def test_omite_secoes_opcionais_em_branco() -> None:
    prompt = _build_prompt("  ", None)
    assert "## Contexto do estudo" not in prompt
    assert "## Instrucoes adicionais" not in prompt
    assert "## Instrucoes gerais" in prompt
