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
        return httpx.Response(204)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        assert reconciliation.wake_auto_review_reconciliation(client) is True

    assert len(requests) == 1
    assert requests[0].method == "POST"
    assert (
        str(requests[0].url)
        == "https://frontend.example.com/api/internal/auto-review/reconcile"
    )
    assert requests[0].headers["Authorization"] == "Bearer reconciliation-secret"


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
