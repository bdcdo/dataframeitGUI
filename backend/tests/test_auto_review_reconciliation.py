import httpx
import pytest

from services import auto_review_reconciliation as reconciliation


def _configure_wakeup(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        reconciliation.settings,
        "frontend_internal_url",
        "https://frontend.example.com/",
    )
    monkeypatch.setattr(
        reconciliation.settings,
        "auto_review_reconciliation_secret",
        "reconciliation-secret",
    )


def test_wakeup_posts_to_internal_route_with_dedicated_bearer(monkeypatch) -> None:
    _configure_wakeup(monkeypatch)
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"remaining": 0})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is True

    assert len(requests) == 1
    assert requests[0].method == "POST"
    assert (
        str(requests[0].url)
        == "https://frontend.example.com/api/internal/auto-review/reconcile"
    )
    assert requests[0].headers["Authorization"] == "Bearer reconciliation-secret"


def test_wakeup_repeats_while_due_requests_remain(monkeypatch) -> None:
    # A rota drena até 500 pedidos por chamada e devolve o que sobrou.
    _configure_wakeup(monkeypatch)
    remaining = iter([900, 400, 0])
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"remaining": next(remaining)})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is True
    assert calls == 3


def test_wakeup_gives_up_after_max_rounds(monkeypatch, caplog) -> None:
    _configure_wakeup(monkeypatch)
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"remaining": 7})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        woke = reconciliation.wake_auto_review_reconciliation(client, max_rounds=2)
    assert woke is False
    assert calls == 2
    assert "cli reconcile" in caplog.text


def test_wakeup_keeps_draining_after_partial_failure(monkeypatch) -> None:
    # A rota responde 503 quando algum pedido falhou; ele já foi adiado no
    # banco, e o resto da fila ainda tem de ser drenado.
    _configure_wakeup(monkeypatch)
    responses = iter(
        [
            httpx.Response(503, json={"failed": 1, "remaining": 600}),
            httpx.Response(200, json={"failed": 0, "remaining": 0}),
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return next(responses)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is True


def test_quiet_wakeup_does_not_warn(monkeypatch, caplog) -> None:
    monkeypatch.setattr(reconciliation.settings, "frontend_internal_url", "")
    assert reconciliation.wake_auto_review_reconciliation(quiet=True) is False
    assert "disabled" not in caplog.text


def test_wakeup_failure_is_best_effort(monkeypatch, caplog) -> None:
    _configure_wakeup(monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("frontend unavailable", request=request)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is False

    assert "Failed to wake auto-review reconciliation" in caplog.text


def test_wakeup_http_error_is_not_success(monkeypatch) -> None:
    _configure_wakeup(monkeypatch)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is False


@pytest.mark.parametrize(
    ("url", "secret"),
    [("", "reconciliation-secret"), ("https://frontend.example.com", "")],
)
def test_wakeup_is_disabled_without_url_or_secret(monkeypatch, url, secret) -> None:
    monkeypatch.setattr(reconciliation.settings, "frontend_internal_url", url)
    monkeypatch.setattr(
        reconciliation.settings, "auto_review_reconciliation_secret", secret
    )

    def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("não deveria chamar o frontend")

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is False
