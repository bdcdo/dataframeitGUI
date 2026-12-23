"""Monta a classe Pydantic do schema a partir de `projects.pydantic_fields`.

A classe só existe para a chamada do LLM: o `dataframeit` lê nela os nomes, as
anotações e as descrições, e o runner lê no `json_schema_extra` o que decide a
run (`target`, condição de visibilidade e prompt de justificativa). O resto do
campo (id, obrigatoriedade, revisão da pergunta) não chega ao LLM.
"""

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, create_model

VISIBILITY_KEY = "visible_if"
"""Chave de `json_schema_extra` com a condição de visibilidade do campo.

A biblioteca `dataframeit` usa `condition` em `json_schema_extra` com outro
sentido (execução condicional na busca por campo) e recusa o modelo que a traz
fora desse modo; por isso a visibilidade tem nome próprio no modelo.
"""


def build_model_from_fields(fields: list[dict[str, Any]]) -> type[BaseModel]:
    """A classe `Analysis` com um atributo por campo, na ordem do schema."""
    definitions: dict[str, Any] = {
        field["name"]: _field_definition(field) for field in fields
    }
    return create_model("Analysis", **definitions)


def _field_definition(field: dict[str, Any]) -> tuple[Any, Any]:
    annotation = _annotation(field)
    options: dict[str, Any] = {"description": _description(field)}
    extra = _extra(field)
    if extra:
        options["json_schema_extra"] = extra
    # Campo condicional pode não ter resposta: o LLM precisa poder omiti-lo.
    if field.get("condition"):
        return Optional[annotation], Field(default=None, **options)
    return annotation, Field(**options)


def _annotation(field: dict[str, Any]) -> Any:
    choices = field.get("options")
    if choices and field["type"] == "single":
        return Literal[tuple(choices)]
    if choices and field["type"] == "multi":
        return list[Literal[tuple(choices)]]  # type: ignore[misc]
    if field.get("subfields"):
        return _subfields_model(field)
    return str


def _subfields_model(field: dict[str, Any]) -> type[BaseModel]:
    """O grupo de subcampos. Sob "pelo menos um", nenhum é obrigatório sozinho."""
    any_is_enough = field.get("subfield_rule") == "at_least_one"
    definitions: dict[str, Any] = {}
    for subfield in field["subfields"]:
        label = subfield["label"]
        if subfield.get("required") and not any_is_enough:
            definitions[subfield["key"]] = (str, Field(description=label))
        else:
            definitions[subfield["key"]] = (
                Optional[str],
                Field(default=None, description=label),
            )
    return create_model(f"_{field['name']}_fields", **definitions)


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


def _extra(field: dict[str, Any]) -> dict[str, Any]:
    """Só o que o runner lê; ausência é o default de cada chave."""
    extra: dict[str, Any] = {}
    if field.get("target") and field["target"] != "all":
        extra["target"] = field["target"]
    if field.get("condition"):
        extra[VISIBILITY_KEY] = field["condition"]
    justification_prompt = (field.get("justification_prompt") or "").strip()
    if justification_prompt:
        extra["justification_prompt"] = justification_prompt
    return extra
