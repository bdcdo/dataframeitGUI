"""Segura a Machine acordada enquanto houver job de LLM em curso.

Com autostop ligado no fly.toml, o proxy do Fly pausa ou para a Machine que
não vê tráfego. Os jobs rodam em BackgroundTasks depois que o POST /run já
respondeu, então um job longo, sem ninguém olhando a tela, não gera tráfego e o
proxy a pausaria no meio dele. Enquanto houver job ativo, o processo abre uma
requisição a si mesmo pela borda do Fly e a mantém aberta: para o proxy é uma
conexão em curso, e Machine com conexão não é pausada. Sem job, o stream
termina. Hoje a API fica sempre ligada (auto_stop "off", motivo em fly.toml) e
este stream não muda nada; ele fica como proteção dos jobs se o autostop
voltar em outra forma.
"""

import asyncio
import hmac
import logging
import os
import secrets
import time
from collections.abc import AsyncIterator
from contextlib import suppress

import httpx

from services.llm_runner import active_job_count

logger = logging.getLogger(__name__)

KEEPALIVE_PATH = "/internal/keepalive"
TOKEN_HEADER = "X-Keepalive-Token"
# Gerado no boot e nunca exposto: só este processo conhece o valor, então
# ninguém de fora segura a Machine ligada abrindo o stream.
_TOKEN = secrets.token_urlsafe(32)
# Um byte a cada 15 s mantém a conexão com dado trafegando, abaixo dos timeouts
# de ociosidade do caminho, e o fim do último job fecha o stream em até 15 s.
_STREAM_TICK_SECONDS = 15.0
_IDLE_CHECK_SECONDS = 5.0
_RETRY_SECONDS = 5.0

# Acorda o loop assim que `init_job` registra um job, fechando a janela de até
# `_IDLE_CHECK_SECONDS` entre o retorno do POST /run e a abertura do stream.
# O par (loop, event) é registrado pelo loop em execução e limpo no finally para
# sobreviver a múltiplos event loops em testes.
_wake_loop: asyncio.AbstractEventLoop | None = None
_wake_event: asyncio.Event | None = None


def notify_job_started() -> None:
    """Sinaliza ao loop de keepalive que há um job ativo para abrir o stream já."""
    loop = _wake_loop
    event = _wake_event
    if loop is None or event is None or loop.is_closed():
        return
    with suppress(RuntimeError):
        loop.call_soon_threadsafe(event.set)


def is_keepalive_token(value: str | None) -> bool:
    # Compara bytes, e não str: `hmac.compare_digest` levanta TypeError com str
    # que tenha caractere fora do ASCII, e o Starlette decodifica o header como
    # latin-1, então um header com byte alto viraria 500 em vez do 404 da rota.
    return value is not None and hmac.compare_digest(value.encode(), _TOKEN.encode())


async def keepalive_stream() -> AsyncIterator[bytes]:
    while active_job_count() > 0:
        yield b"\n"
        await asyncio.sleep(_STREAM_TICK_SECONDS)


async def _hold_keepalive_stream(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    retry_seconds: float,
) -> None:
    opened_at = time.monotonic()
    try:
        async with client.stream("GET", url, headers=headers) as response:
            response.raise_for_status()
            async for _ in response.aiter_bytes():
                pass
    except Exception:
        # Conexão caída não encerra o job; só abre a janela em que o
        # proxy poderia pausar a Machine. Reabrir logo é o conserto.
        logger.warning("Job keepalive connection failed", exc_info=True)
        await asyncio.sleep(retry_seconds)
        return

    # Em jobs longos (>1h), o proxy da borda pode encerrar o stream com EOF
    # limpo (sem exceção). Se ainda houver job ativo, reabrimos: imediatamente
    # após um stream longo, ou após `retry_seconds` se o encerramento foi
    # prematuro (evita loop apertado).
    if active_job_count() > 0:
        elapsed = time.monotonic() - opened_at
        if elapsed < _STREAM_TICK_SECONDS:
            logger.warning(
                "Job keepalive stream closed early (%.1fs) with active jobs; retrying",
                elapsed,
            )
            await asyncio.sleep(retry_seconds)
        else:
            logger.info(
                "Job keepalive stream closed cleanly after %.1fs with active jobs; reopening",
                elapsed,
            )


async def run_job_keepalive_loop(
    client: httpx.AsyncClient | None = None,
    *,
    idle_check_seconds: float = _IDLE_CHECK_SECONDS,
    retry_seconds: float = _RETRY_SECONDS,
) -> None:
    # O Fly injeta as duas variáveis em toda Machine. Fora dele (dev, testes)
    # não há proxy que pause nada, e o loop não faz nada.
    app_name = os.environ.get("FLY_APP_NAME")
    machine_id = os.environ.get("FLY_MACHINE_ID")
    if not app_name or not machine_id:
        return
    url = f"https://{app_name}.fly.dev{KEEPALIVE_PATH}"
    # `fly-force-instance-id` prende a requisição nesta Machine: num deploy
    # bluegreen há duas, e o stream que caísse na nova seguraria a errada.
    headers = {TOKEN_HEADER: _TOKEN, "fly-force-instance-id": machine_id}

    global _wake_loop, _wake_event
    wake_event = asyncio.Event()
    _wake_loop = asyncio.get_running_loop()
    _wake_event = wake_event

    owns_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=httpx.Timeout(10.0, read=60.0))
    try:
        while True:
            wake_event.clear()
            if active_job_count() == 0:
                with suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(
                        wake_event.wait(), timeout=idle_check_seconds
                    )
                continue
            await _hold_keepalive_stream(client, url, headers, retry_seconds)
    finally:
        if _wake_event is wake_event:
            _wake_loop = None
            _wake_event = None
        if owns_client:
            await client.aclose()
