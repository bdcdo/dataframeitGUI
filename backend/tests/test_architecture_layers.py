"""Contrato de arquitetura em camadas do backend Python.

Garante que o grafo de imports internos em ``backend/`` seja um DAG em camadas
estritamente ordenadas: nenhum modulo pode importar outro da mesma camada ou de
uma camada superior (o que tambem impede ciclos por construcao), e todo modulo
produtivo novo precisa declarar sua camada aqui.
"""

from __future__ import annotations

import ast
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parent.parent

# Camadas ordenadas de baixo (0) para cima (3):
#   0 — config e compilador puro sem dependencia interna
#   1 — infraestrutura (Supabase, reconciliacao) e avaliador de condicoes
#   2 — orquestracao do LLM
#   3 — entrada CLI
MODULE_LAYERS: dict[str, int] = {
    "config": 0,
    "services": 0,
    "services.pydantic_compiler": 0,
    "services.supabase_client": 1,
    "services.auto_review_reconciliation": 1,
    "services.condition_evaluator": 1,
    "services.llm_runner": 2,
    "cli": 3,
}

EXCLUDED_DIR_NAMES = frozenset(
    {"tests", ".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
)


def _module_name(path: Path, root: Path) -> str:
    rel = path.relative_to(root).with_suffix("")
    parts = list(rel.parts)
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def _discover_modules(root: Path) -> dict[str, Path]:
    modules: dict[str, Path] = {}
    for py_file in sorted(root.rglob("*.py")):
        rel_parts = py_file.relative_to(root).parts
        if any(part in EXCLUDED_DIR_NAMES for part in rel_parts):
            continue
        name = _module_name(py_file, root)
        if name:
            modules[name] = py_file
    return modules


def _resolve_relative(
    current_module: str, is_package: bool, level: int, module: str | None
) -> str:
    pkg_parts = (
        current_module.split(".") if is_package else current_module.split(".")[:-1]
    )
    up = level - 1
    base = pkg_parts[: len(pkg_parts) - up] if up > 0 else pkg_parts
    if module:
        return ".".join([*base, module])
    return ".".join(base)


def _import_candidates(node: ast.AST, mod: str, is_pkg: bool) -> list[str]:
    if isinstance(node, ast.Import):
        return [alias.name for alias in node.names]
    if not isinstance(node, ast.ImportFrom):
        return []
    base = (
        _resolve_relative(mod, is_pkg, node.level, node.module)
        if node.level > 0
        else (node.module or "")
    )
    candidates = [base] if base else []
    for alias in node.names:
        if alias.name != "*":
            candidates.append(f"{base}.{alias.name}" if base else alias.name)
    return candidates


def _resolve_known_module(
    cand: str,
    mod: str,
    known: set[str],
    top_names: set[str],
) -> str | None:
    if cand == mod:
        return None
    if cand in known:
        return cand
    if cand.split(".")[0] in top_names:
        parent = ".".join(cand.split(".")[:-1])
        if parent in known and parent != mod:
            return parent
    return None


def _extract_internal_edges(modules: dict[str, Path]) -> dict[str, set[str]]:
    known = set(modules)
    top_names = {m.split(".")[0] for m in known}
    edges: dict[str, set[str]] = {m: set() for m in known}

    for mod, path in modules.items():
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        is_pkg = path.name == "__init__.py"
        for node in ast.walk(tree):
            for cand in _import_candidates(node, mod, is_pkg):
                target = _resolve_known_module(cand, mod, known, top_names)
                if target is not None:
                    edges[mod].add(target)

    return edges


def _find_layer_violations(
    edges: dict[str, set[str]],
    layers: dict[str, int],
) -> list[str]:
    violations: list[str] = []
    for src, targets in sorted(edges.items()):
        src_layer = layers[src]
        for dst in sorted(targets):
            dst_layer = layers[dst]
            if dst_layer >= src_layer:
                kind = "inversao" if dst_layer > src_layer else "mesma camada"
                violations.append(
                    f"{src} (L{src_layer}) -> {dst} (L{dst_layer}) [{kind}]"
                )
    return violations


def test_all_backend_modules_have_declared_layer() -> None:
    discovered = set(_discover_modules(BACKEND_ROOT))
    declared = set(MODULE_LAYERS)

    undeclared = sorted(discovered - declared)
    stale = sorted(declared - discovered)
    assert not undeclared, (
        f"Modulos sem camada declarada em MODULE_LAYERS: {undeclared}"
    )
    assert not stale, f"Entradas orfas em MODULE_LAYERS sem arquivo no disco: {stale}"


def test_backend_imports_never_invert_or_cycle() -> None:
    modules = _discover_modules(BACKEND_ROOT)
    edges = _extract_internal_edges(modules)
    violations = _find_layer_violations(edges, MODULE_LAYERS)
    assert not violations, "Violacoes de camada no backend:\n  - " + "\n  - ".join(
        violations
    )


def test_layer_checker_rejects_inversion_same_layer_and_cycle() -> None:
    layers = {"a": 0, "b": 1, "c": 1}
    inversion = _find_layer_violations({"a": {"b"}, "b": set(), "c": set()}, layers)
    assert inversion == ["a (L0) -> b (L1) [inversao]"]

    same_layer = _find_layer_violations({"a": set(), "b": {"c"}, "c": set()}, layers)
    assert same_layer == ["b (L1) -> c (L1) [mesma camada]"]

    cycle = _find_layer_violations({"a": {"b"}, "b": {"a"}, "c": set()}, layers)
    assert any("a (L0) -> b (L1)" in v for v in cycle)
