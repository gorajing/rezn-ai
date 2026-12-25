from fastapi.testclient import TestClient

from rezn_ai.api.main import app


def test_health_exposes_weave_project():
    client = TestClient(app)

    response = client.get("/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "weave_project": "rezn-ai/rezn-ai",
    }


def test_health_is_503_only_when_a_required_redis_is_down(monkeypatch) -> None:
    from fastapi.testclient import TestClient

    from rezn_ai.api import main

    class DownStore:
        def ping(self) -> bool:
            return False

    http = TestClient(main.app)
    monkeypatch.setattr(main, "store", DownStore())
    monkeypatch.setenv("REDIS_REQUIRED", "false")
    monkeypatch.setenv("REZN_PRODUCTION", "false")
    assert http.get("/health").status_code == 200
    monkeypatch.setenv("REDIS_REQUIRED", "true")
    assert http.get("/health").status_code == 503
