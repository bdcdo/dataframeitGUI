"""Sinal best-effort para o frontend drenar a outbox da auto-revisão.

A RPC que publica a resposta LLM também grava o pedido na outbox durável
(`auto_review_reconciliation_requests`); quem drena é o Next.js, na rota
interna abaixo e depois de cada save no app. O CLI chama este sinal durante a
execução, a intervalos, e ao fim dela, para a auto-revisão não esperar o
próximo save. A falha do sinal não perde trabalho: o pedido continua na outbox,
e `python -m cli reconcile` repete o sinal.
"""

import logging

import httpx

from config import settings

logger = logging.getLogger(__name__)

_RECONCILIATION_PATH = "/api/internal/auto-review/reconcile"
# Cada chamada drena até 500 pedidos em sequência no servidor
# (`drainAutoReviewReconciliationRequests`), o que passa de 10 s.
_WAKEUP_TIMEOUT_SECONDS = 120.0
# Teto de chamadas por sinal: a rota devolve `remaining`, e o sinal repete
# enquanto sobrar pedido vencido, sem virar laço infinito se a fila não andar.
_MAX_DRAIN_ROUNDS = 20


def _reconciliation_url() -> str | None:
    base_url = settings.frontend_internal_url.strip().rstrip("/")
    if not base_url or not settings.auto_review_reconciliation_secret:
        return None
    return f"{base_url}{_RECONCILIATION_PATH}"


def _remaining(response: httpx.Response) -> int:
    try:
        remaining = response.json().get("remaining", 0)
    except (ValueError, AttributeError):
        return 0
    return remaining if isinstance(remaining, int) else 0


def wake_auto_review_reconciliation(
    client: httpx.Client | None = None, *, max_rounds: int = _MAX_DRAIN_ROUNDS
) -> bool:
    """Pede ao frontend que drene a outbox até esvaziá-la, ou até `max_rounds`.

    Devolve True quando a fila vencida ficou vazia; False se o sinal está
    desligado, se uma chamada falhou ou se ainda sobrou pedido.
    """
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
        remaining = 0
        for _ in range(max_rounds):
            response = client.post(
                url,
                headers={
                    "Authorization": (
                        f"Bearer {settings.auto_review_reconciliation_secret}"
                    )
                },
            )
            response.raise_for_status()
            remaining = _remaining(response)
            if remaining == 0:
                return True
        logger.warning(
            "Auto-review reconciliation still has %d due request(s); "
            "run `python -m cli reconcile` again.",
            remaining,
        )
        return False
    except Exception:
        logger.warning("Failed to wake auto-review reconciliation", exc_info=True)
        return False
    finally:
        if owns_client:
            client.close()
