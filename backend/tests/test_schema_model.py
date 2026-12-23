"""O modelo do LLM montado do JSON é o mesmo que o código gerado dava.

O código (`generatePydanticCode` → `build_model_from_code`) é o caminho que o
runner usava. A comparação é do modelo pronto para o provider, e não da classe
recém-montada: o que fica só no código (id, `field_type`...) sai antes da chamada.
"""

import json
from pathlib import Path

import pytest

from services import llm_runner
from services.llm_runner import _prepare_llm_model
from services.pydantic_compiler import build_model_from_code
from services.schema_model import build_model_from_fields

# O gerador de casos sorteia de propósito nomes como `json` e `copy`, que a GUI
# aceita e o Pydantic compila com aviso de que sombreiam atributo do BaseModel.
pytestmark = pytest.mark.filterwarnings(
    "ignore:Field name .* shadows an attribute:UserWarning"
)

_CASES = json.loads(
    (Path(__file__).parent / "schema_roundtrip_cases.json").read_text(encoding="utf-8")
)


def _prepared(fields: list[dict], include_justifications: bool) -> tuple:
    prepared = _prepare_llm_model(fields, include_justifications)
    model = prepared.model_class
    return (
        # Serializado: a ordem das propriedades também chega ao LLM.
        json.dumps(model.model_json_schema(), ensure_ascii=False),
        {
            name: (info.annotation, info.is_required(), info.json_schema_extra)
            for name, info in model.model_fields.items()
        },
        prepared.nested_field_map,
        prepared.field_conditions,
    )


@pytest.mark.parametrize("include_justifications", [False, True])
@pytest.mark.parametrize("case", _CASES, ids=lambda case: f"caso-{case['case']}")
def test_json_e_codigo_dao_o_mesmo_modelo(monkeypatch, case, include_justifications):
    from_fields = _prepared(case["fields"], include_justifications)
    monkeypatch.setattr(
        llm_runner,
        "build_model_from_fields",
        lambda _fields: build_model_from_code(case["code"]),
    )

    assert from_fields == _prepared(case["fields"], include_justifications)


def test_descricao_leva_formato_sentinelas_e_instrucoes():
    model = build_model_from_fields(
        [
            {
                "name": "quando",
                "type": "date",
                "options": ["Não consta"],
                "description": "Quando?",
                "help_text": "  Olhe a capa ",
            }
        ]
    )

    assert model.model_fields["quando"].description == (
        "Quando?. Formato: DD/MM/AAAA (use XX para partes desconhecidas)"
        ". Caso não seja possível informar a data, "
        'usar um dos seguintes valores: "Não consta"'
        ". Instrucoes: Olhe a capa"
    )
