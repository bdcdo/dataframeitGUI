"""Sinal best-effort para o frontend drenar a outbox da auto-revisão.

A RPC que publica a resposta LLM também grava o pedido na outbox durável
(`auto_review_reconciliation_requests`); quem drena é o Next.js, na rota
interna abaixo e depois de cada save no app. O CLI chama este sinal ao fim de
cada execução para a auto-revisão não esperar o próximo save. A falha do sinal
não perde trabalho: o pedido continua na outbox, e `python -m cli reconcile`
repete o sinal.
"""

import logging

import httpx

from config import settings

logger = logging.getLogger(__name__)

_RECONCILIATION_PATH = "/api/internal/auto-review/reconcile"
_WAKEUP_TIMEOUT_SECONDS = 10.0


def _reconciliation_url() -> str | None:
    base_url = settings.frontend_internal_url.strip().rstrip("/")
    if not base_url or not settings.auto_review_reconciliation_secret:
        return None
    return f"{base_url}{_RECONCILIATION_PATH}"


def wake_auto_review_reconciliation(client: httpx.Client | None = None) -> bool:
    """Pede ao frontend que drene a outbox, sem ser dono do estado dela."""
    url = _reconciliation_url()
    if url is None:
        logger.warning(
            "Auto-review reconciliation wakeup disabled: configure "
            "FRONTEND_INTERNAL_URL and AUTO_REVIEW_RECONCILIATION_SECRET."
        )
        return False

    owns_client = client is None
    if client is None:
        client = httpx.Client(timeout=_WAKEUP_TIMEOUT_SECONDS)

    try:
        response = client.post(
            url,
            headers={
                "Authorization": (
                    f"Bearer {settings.auto_review_reconciliation_secret}"
                )
            },
        )
        response.raise_for_status()
        return True
    except Exception:
        logger.warning("Failed to wake auto-review reconciliation", exc_info=True)
        return False
    finally:
        if owns_client:
            client.close()
