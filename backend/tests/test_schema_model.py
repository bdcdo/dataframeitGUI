"""O modelo que vai ao LLM, montado de `projects.pydantic_fields`."""

import json
from typing import Any

import pandas as pd
import pytest

from services.llm_runner import _expected_llm_fields, _prepare_llm_model
from services.schema_model import build_model_from_fields


def _field(name: str, **properties: Any) -> dict[str, Any]:
    return {
        "id": f"id-{name}",
        "name": name,
        "type": "text",
        "options": None,
        "description": f"{name}?",
        **properties,
    }


def _properties(*fields: dict[str, Any]) -> dict[str, Any]:
    return build_model_from_fields(list(fields)).model_json_schema()["properties"]


def _required(*fields: dict[str, Any]) -> list[str]:
    return build_model_from_fields(list(fields)).model_json_schema().get("required", [])


def _group(**properties: Any) -> dict[str, Any]:
    return _field(
        "doc",
        subfields=[
            {"key": "part_a", "label": "Parte A", "required": True},
            {"key": "part_b", "label": "Parte B", "required": False},
        ],
        **properties,
    )


def test_tipo_da_pergunta_decide_o_que_o_llm_pode_responder():
    properties = _properties(
        _field("unica", type="single", options=["Sim", "Não"]),
        _field("varias", type="multi", options=["a", "b"]),
        _field("livre"),
        _field("aberta", type="text", options=["não entra"]),
    )

    assert properties["unica"]["enum"] == ["Sim", "Não"]
    assert properties["varias"]["type"] == "array"
    assert properties["varias"]["items"]["enum"] == ["a", "b"]
    assert properties["livre"]["type"] == "string"
    assert properties["aberta"] == {
        "description": "aberta?",
        "title": "Aberta",
        "type": "string",
    }
    assert list(properties) == ["unica", "varias", "livre", "aberta"]


def test_so_a_pergunta_condicional_pode_ficar_sem_resposta():
    # `required: False` é regra da tela: o LLM responde assim mesmo.
    condition = {"field": "a", "equals": "Sim"}

    assert _required(
        _field("a"), _field("b", required=False), _field("c", condition=condition)
    ) == ["a", "b"]


def test_descricao_leva_formato_sentinelas_e_instrucoes():
    properties = _properties(
        _field(
            "quando",
            type="date",
            options=["Não consta"],
            description="Quando?",
            help_text="  Olhe a capa ",
        )
    )

    assert properties["quando"]["description"] == (
        "Quando?. Formato: DD/MM/AAAA (use XX para partes desconhecidas)"
        ". Caso não seja possível informar a data, "
        'usar um dos seguintes valores: "Não consta"'
        ". Instrucoes: Olhe a capa"
    )


def test_subcampos_vao_achatados_com_o_rotulo_na_descricao():
    properties = _properties(_field("q1"), _group())

    assert list(properties) == ["q1", "doc__part_a", "doc__part_b"]
    assert properties["doc__part_a"]["description"] == "Parte A"
    assert _required(_group()) == ["doc__part_a"]


@pytest.mark.parametrize(
    "properties",
    [
        {"subfield_rule": "at_least_one"},
        # Um grupo oculto obrigaria o LLM a inventar o valor.
        {"condition": {"field": "q1", "equals": "Sim"}},
    ],
)
def test_subcampo_obrigatorio_fica_opcional_quando_o_grupo_pode_faltar(properties):
    assert _required(_group(**properties)) == []


FIELDS = [
    _field(
        "has_doc",
        type="single",
        options=["Sim", "Não"],
        help_text="Olhe a capa",
        justification_prompt=" Cite o trecho de {name}. ",
    ),
    _field(
        "quando",
        type="date",
        target="llm_only",
        condition={"field": "has_doc", "equals": "Sim"},
    ),
    _group(condition={"field": "has_doc", "equals": "Sim"}),
    _field("so_humano", target="human_only"),
    _field("oculta", target="none", condition={"field": "has_doc", "equals": "Sim"}),
]


def test_prepara_so_as_perguntas_do_llm_com_condicoes_e_grupos():
    prepared = _prepare_llm_model(FIELDS, False)

    assert list(prepared.model_class.model_fields) == [
        "has_doc",
        "quando",
        "doc__part_a",
        "doc__part_b",
    ]
    assert set(prepared.field_conditions) == {"quando", "doc"}
    assert prepared.nested_field_map == {
        "doc": [("doc__part_a", "part_a"), ("doc__part_b", "part_b")]
    }


def test_justificativa_usa_o_prompt_da_pergunta():
    model = _prepare_llm_model(FIELDS, True).model_class

    assert (
        model.model_fields["has_doc_justification"].description
        == "Cite o trecho de has_doc."
    )
    assert "doc__part_a_justification" in model.model_fields
    assert _expected_llm_fields(model) == {"has_doc", "quando", "doc"}


def test_dataframeit_real_entrega_ao_provider_so_o_json_schema(monkeypatch):
    """Atravessa o pacote instalado até `with_structured_output`, sem rede.

    O provider serializa o schema inteiro: metadado de produto ali só inflaria a
    chamada (#697), e a biblioteca recusa chaves que lê com outro sentido.
    """
    from dataframeit import dataframeit
    from langchain import chat_models

    schemas = []

    class FakeChat:
        def with_structured_output(self, model, *, include_raw):
            schemas.append(model.model_json_schema())

            class FakeStructuredChat:
                def invoke(self, _messages):
                    values = {
                        name: "Sim" if name == "has_doc" else "x"
                        for name in model.model_fields
                    }
                    return {"parsed": model.model_validate(values), "raw": None}

            return FakeStructuredChat()

    monkeypatch.setattr(chat_models, "init_chat_model", lambda *_a, **_k: FakeChat())

    result = dataframeit(
        pd.DataFrame([{"id": "1", "texto": "documento"}]),
        _prepare_llm_model(FIELDS, True).model_class,
        "{texto}",
        model="fake",
        provider="openai",
        resume=False,
    )

    assert result["has_doc"].tolist() == ["Sim"]
    assert schemas
    for schema in schemas:
        assert "$defs" not in schema
        for name, prop in schema["properties"].items():
            assert set(prop) <= {
                "anyOf",
                "default",
                "description",
                "enum",
                "title",
                "type",
            }, name
        assert json.dumps(schema, ensure_ascii=False).count("Olhe a capa") == 1
