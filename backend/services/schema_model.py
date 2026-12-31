"""Monta, de `projects.pydantic_fields`, a classe Pydantic que vai ao LLM.

A classe leva só o que o modelo deve ler: nomes, anotações e descrições. O que
decide a run (`target`, condição de visibilidade, prompt de justificativa) o
runner lê direto do JSON.
"""

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, create_model

SUBFIELD_SEPARATOR = "__"
"""Separa pergunta e subcampo no nome achatado (`doc__part_a`).

Dois underscores minimizam a colisão com nomes de campo reais (`q2_id_...`).
"""


def build_model_from_fields(fields: list[dict[str, Any]]) -> type[BaseModel]:
    """A classe `Analysis`, na ordem do schema, com cada subcampo no topo.

    Os subcampos vão achatados porque alguns providers (Gemini em especial)
    achatam em silêncio o objeto aninhado: com subcampos opcionais, o Pydantic
    aceitava o grupo vazio e a resposta era gravada quase sem campo real.
    `subfield_map` diz como remontar o grupo depois.
    """
    definitions: dict[str, Any] = {}
    for field in fields:
        subfields = _subfields(field)
        if subfields:
            for subfield in subfields:
                definitions[_flat_name(field, subfield)] = _attribute(
                    str, subfield["label"], _subfield_is_required(field, subfield)
                )
        else:
            # Pergunta condicional pode não ter resposta: o LLM precisa poder
            # omiti-la.
            definitions[field["name"]] = _attribute(
                _annotation(field), _description(field), not field.get("condition")
            )
    return create_model("Analysis", **definitions)


def subfield_map(fields: list[dict[str, Any]]) -> dict[str, list[tuple[str, str]]]:
    """`{pergunta: [(nome achatado, chave do subcampo)]}` das compostas."""
    return {
        field["name"]: [(_flat_name(field, s), s["key"]) for s in _subfields(field)]
        for field in fields
        if _subfields(field)
    }


def _flat_name(field: dict[str, Any], subfield: dict[str, Any]) -> str:
    return f"{field['name']}{SUBFIELD_SEPARATOR}{subfield['key']}"


def _attribute(annotation: Any, description: str, required: bool) -> tuple[Any, Any]:
    if required:
        return annotation, Field(description=description)
    return Optional[annotation], Field(default=None, description=description)


def _is_choice(field: dict[str, Any]) -> bool:
    return field["type"] in ("single", "multi") and bool(field.get("options"))


def _subfields(field: dict[str, Any]) -> list[dict[str, Any]]:
    return [] if _is_choice(field) else field.get("subfields") or []


def subfield_is_expected(field: dict[str, Any], subfield: dict[str, Any]) -> bool:
    """Se a resposta da pergunta composta fica incompleta sem este subcampo."""
    return (
        bool(subfield.get("required")) and field.get("subfield_rule") != "at_least_one"
    )


def _subfield_is_required(field: dict[str, Any], subfield: dict[str, Any]) -> bool:
    """Sob "pelo menos um", nenhum é obrigatório sozinho; sob condição, também
    não: um grupo oculto obrigaria o LLM a inventar o valor."""
    return subfield_is_expected(field, subfield) and not field.get("condition")


def _annotation(field: dict[str, Any]) -> Any:
    if not _is_choice(field):
        return str
    choices: Any = Literal[tuple(field["options"])]
    return choices if field["type"] == "single" else list[choices]


def _description(field: dict[str, Any]) -> str:
    description = field["description"]
    if field["type"] == "date":
        description += ". Formato: DD/MM/AAAA (use XX para partes desconhecidas)"
        if field.get("options"):
            sentinels = ", ".join(f'"{option}"' for option in field["options"])
            description += (
                ". Caso não seja possível informar a data, "
                f"usar um dos seguintes valores: {sentinels}"
            )
    help_text = (field.get("help_text") or "").strip()
    if help_text:
        description += f". Instrucoes: {help_text}"
    return description
