"""Contratos de boot rápido da API (preparação para Fly.io sob demanda).

Garante dois invariantes:
1. Importar `main` (o que o `uvicorn main:app` faz no cold start) não carrega
   dependências pesadas usadas apenas na execução de jobs LLM (`pandas`,
   `numpy`, `dataframeit`, `langchain*`, `langsmith`).
2. A cópia local `llm_runner.RECOVERABLE_ERRORS` (que evita importar
   `dataframeit.errors` no boot) acompanha a biblioteca instalada.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from services import llm_runner

BACKEND_DIR = Path(__file__).resolve().parent.parent

_FORBIDDEN_BOOT_MODULES = (
    "pandas",
    "numpy",
    "dataframeit",
    "langchain",
    "langchain_core",
    "langsmith",
)


def test_import_main_does_not_load_heavy_llm_dependencies() -> None:
    script = (
        "import json, sys; "
        "import main; "
        f"forbidden = {list(_FORBIDDEN_BOOT_MODULES)!r}; "
        "loaded = [m for m in forbidden if m in sys.modules]; "
        "print(json.dumps(loaded))"
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        cwd=BACKEND_DIR,
        capture_output=True,
        text=True,
        check=True,
    )
    loaded = json.loads(proc.stdout)
    assert loaded == [], (
        f"Importar `main` carregou módulos pesados no boot: {loaded}. "
        "Mantenha-os lazy em `services/llm_runner.py` para preservar o cold start <= 5 s."
    )


def test_recoverable_errors_matches_installed_dataframeit() -> None:
    from dataframeit.errors import RECOVERABLE_ERRORS as library_recoverable_errors

    assert llm_runner.RECOVERABLE_ERRORS == library_recoverable_errors
