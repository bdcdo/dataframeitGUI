"""Nomes de campo que o Pydantic recusa: paridade com a GUI (#525).

`reserved_field_names.json` é a cópia das listas de `pydanticFieldNameIssue`
(frontend/src/lib/pydantic-field.ts), que o Vitest confere contra o TS. Aqui o
arquivo é conferido contra o modelo que vai ao LLM, nos dois sentidos: todo nome
listado é recusado, e todo outro atributo do BaseModel serve. Uma versão nova do
Pydantic que reserve mais um nome reprova no segundo teste, antes de a GUI deixar
salvar um schema com que a run não começa.

As palavras-chave do Python só valem para o código gerado, que a GUI mostra: o
modelo montado do JSON as aceita.
"""

import json
import re
from pathlib import Path

import pytest
from pydantic import BaseModel

from services.schema_model import build_model_from_fields

_RESERVED = json.loads(
    (Path(__file__).parent / "reserved_field_names.json").read_text(encoding="utf-8")
)
_REFUSED = _RESERVED["pydantic_reserved"] + _RESERVED["private_examples"]
# Mesmo regex de PYTHON_IDENTIFIER no frontend, sem o `_` inicial, que a GUI
# recusa por regra e não por lista.
_PUBLIC_IDENTIFIER = re.compile(r"^[a-z][a-z0-9_]*$")


def _builds(name: str) -> bool:
    try:
        model = build_model_from_fields(
            [{"name": name, "type": "text", "options": None, "description": "d"}]
        )
        return name in model(**{name: "x"}).model_dump()
    except Exception:  # noqa: BLE001 — qualquer recusa conta
        return False


@pytest.mark.parametrize("name", _REFUSED)
def test_reserved_name_is_refused(name):
    assert not _builds(name)


@pytest.mark.filterwarnings("ignore:Field name .* shadows an attribute")
def test_every_other_basemodel_attribute_works():
    candidates = [n for n in dir(BaseModel) if _PUBLIC_IDENTIFIER.match(n)]
    refused = [n for n in candidates if n not in _REFUSED and not _builds(n)]
    assert refused == [], (
        "o Pydantic recusa nomes que a GUI deixa salvar; inclua-os em "
        "PYDANTIC_RESERVED_NAMES e em reserved_field_names.json"
    )
