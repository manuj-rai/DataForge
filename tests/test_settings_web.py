"""Settings page API (edit .env, apply live, guard the password) and the maintenance tools."""

import os

import pytest

from dataforge.config import Settings, read_env_file
from dataforge.web import create_app
from dataforge.web.context import services
from dataforge.web.settings_catalog import FIELDS
from tests.conftest import FakeSqlClient

HEADERS = {"X-Requested-With": "fetch"}
BASE_ENV = "DB_SERVER=db01\nDB_NAME=crm\nDB_USER=app\nDB_PASSWORD=s3cret-pw\n"


@pytest.fixture(autouse=True)
def clean_environment(monkeypatch):
    for key in [*FIELDS, "SETTINGS_EDITABLE"]:
        monkeypatch.delenv(key, raising=False)


@pytest.fixture
def setup(tmp_path, tables):
    env_file = tmp_path / ".env"
    env_file.write_text(BASE_ENV + f"INSTANCE_DIR={tmp_path / 'instance'}\nLOG_DIR={tmp_path / 'logs'}\n", encoding="utf-8")
    seen = []

    def factory(db):
        seen.append(db)
        return FakeSqlClient(tables)

    def make(extra_env=""):
        if extra_env:
            env_file.write_text(env_file.read_text(encoding="utf-8") + extra_env, encoding="utf-8")
        settings = Settings.from_env({**read_env_file(env_file), **os.environ})
        app = create_app(settings, client_factory=factory, env_file=env_file)
        app.testing = True
        return app, app.test_client()

    return make, env_file, seen


def put(client, values):
    return client.put("/api/settings", json={"values": values}, headers=HEADERS)


def field(form, key):
    return next(f for g in form["groups"] for f in g["fields"] if f["key"] == key)


def test_form_lists_values_and_hides_secrets(setup):
    _, client = setup[0]()
    form = client.get("/api/settings").get_json()
    assert form["editable"] and form["configured"]
    assert field(form, "DB_SERVER")["value"] == "db01" and field(form, "DB_SERVER")["source"] == "file"
    assert field(form, "DEFAULT_SCHEMA")["value"] == "dbo" and field(form, "DEFAULT_SCHEMA")["source"] == "default"
    password = field(form, "DB_PASSWORD")
    assert password["is_set"] and password["value"] == ""
    assert "s3cret-pw" not in client.get("/api/settings").get_data(as_text=True)
    assert "s3cret-pw" not in client.get("/settings").get_data(as_text=True)


def test_save_writes_env_and_applies_immediately(setup, tables, contacts_csv):
    make, env_file, _ = setup
    app, client = make()
    res = put(client, {"DEFAULT_SCHEMA": "staging", "MAX_UPLOAD_MB": "5", "UI_THEME": "dark", "DB_ENCRYPT": True})
    assert res.status_code == 200, res.get_json()
    assert res.get_json()["saved"] == ["DB_ENCRYPT", "DEFAULT_SCHEMA", "MAX_UPLOAD_MB", "UI_THEME"]
    saved = read_env_file(env_file)
    assert (saved["DEFAULT_SCHEMA"], saved["MAX_UPLOAD_MB"], saved["DB_ENCRYPT"]) == ("staging", "5", "true")
    assert saved["DB_PASSWORD"] == "s3cret-pw"  # untouched

    running = services(app).settings
    assert running.imports.schema == "staging" and running.database.encrypt and running.ui_theme == "dark"
    assert app.config["MAX_CONTENT_LENGTH"] == 5 * 1024 * 1024
    assert 'data-default-theme="dark"' in client.get("/").get_data(as_text=True)

    # A bare table name now lands in the new default schema.
    with open(contacts_csv, "rb") as f:
        up = client.post("/api/uploads", data={"file": (f, "c.csv")}, headers=HEADERS).get_json()
    analysis = client.post("/api/analyze", json={"upload_id": up["upload_id"], "table_name": "Leads"}, headers=HEADERS)
    assert analysis.get_json()["table_name"] == "staging.Leads"


def test_invalid_value_is_rejected_with_its_field(setup):
    make, env_file, _ = setup
    _, client = make()
    before = env_file.read_text(encoding="utf-8")
    res = put(client, {"FUZZY_MATCH_THRESHOLD": "2"})
    assert res.status_code == 400 and res.get_json()["field"] == "FUZZY_MATCH_THRESHOLD"
    assert put(client, {"NOT_A_SETTING": "x"}).status_code == 400
    assert put(client, {"DB_NAME": "a\nINJECTED=1"}).status_code == 400
    assert env_file.read_text(encoding="utf-8") == before


def test_password_must_be_retyped_when_the_target_changes(setup):
    make, env_file, seen = setup
    _, client = make()
    res = put(client, {"DB_SERVER": "attacker.example"})
    assert res.status_code == 400 and res.get_json()["field"] == "DB_PASSWORD"

    # The connection test follows the same rule, so the saved password is never sent anywhere new.
    res = client.post("/api/settings/test-connection", json={"values": {"DB_SERVER": "attacker.example"}}, headers=HEADERS)
    assert res.status_code == 400 and not any(db.server == "attacker.example" for db in seen)

    assert put(client, {"DB_SERVER": "sql02", "DB_PASSWORD": "new-pw"}).status_code == 200
    assert read_env_file(env_file)["DB_PASSWORD"] == "new-pw"


def test_empty_secret_keeps_it_and_null_removes_it(setup):
    make, env_file, _ = setup
    _, client = make("DB_CONNECTION_STRING=DSN=legacy\n")
    assert put(client, {"DB_PASSWORD": "", "DB_CONNECTION_STRING": None}).status_code == 200
    saved = read_env_file(env_file)
    assert saved["DB_PASSWORD"] == "s3cret-pw" and "DB_CONNECTION_STRING" not in saved


def test_test_connection_can_use_unsaved_values(setup):
    make, _, seen = setup
    _, client = make()
    res = client.post("/api/settings/test-connection", json={"values": {"DB_NAME": "other", "DB_PASSWORD": "pw2"}},
                      headers=HEADERS).get_json()
    assert res["ok"] and seen[-1].name == "other" and seen[-1].password == "pw2"


def test_values_from_the_environment_are_locked(setup, monkeypatch):
    make, _, _ = setup
    monkeypatch.setenv("URL_PREFIX", "/dataforge")
    _, client = make()
    assert field(client.get("/api/settings").get_json(), "URL_PREFIX")["locked"]
    assert put(client, {"URL_PREFIX": "/other"}).status_code == 400


def test_folder_changes_wait_for_a_restart(setup, tmp_path):
    make, _, _ = setup
    app, client = make()
    before = services(app).settings.instance_dir
    res = put(client, {"INSTANCE_DIR": str(tmp_path / "elsewhere")}).get_json()
    assert res["restart_required"] == ["INSTANCE_DIR"]
    assert services(app).settings.instance_dir == before
    assert field(res["form"], "INSTANCE_DIR")["pending_restart"]


def test_read_only_mode(setup):
    make, _, _ = setup
    _, client = make("SETTINGS_EDITABLE=false\n")
    assert put(client, {"DEFAULT_SCHEMA": "x"}).status_code == 403
    assert client.get("/api/maintenance").status_code == 403
    assert client.delete("/api/maintenance/history", headers=HEADERS).status_code == 403
    assert "Read-only" in client.get("/settings").get_data(as_text=True)


# ── Maintenance ────────────────────────────────────────

def test_maintenance_overview_purge_and_clear(setup, contacts_csv):
    make, _, _ = setup
    app, client = make()
    with open(contacts_csv, "rb") as f:
        client.post("/api/uploads", data={"file": (f, "c.csv")}, headers=HEADERS)
    services(app).history.record({"file_name": "a.csv", "table_name": "dbo.A", "state": "succeeded"})

    overview = client.get("/api/maintenance").get_json()
    assert overview["uploads"]["count"] == 1 and overview["history"]["count"] == 1

    assert client.delete("/api/maintenance/uploads", headers=HEADERS).get_json()["removed"] == 1
    assert client.delete("/api/maintenance/history", headers=HEADERS).get_json()["removed"] == 1
    overview = client.get("/api/maintenance").get_json()
    assert overview["uploads"]["count"] == 0 and overview["history"]["count"] == 0


def test_log_viewer_filters_by_level(setup):
    make, _, _ = setup
    app, client = make()
    log_file = services(app).settings.log_file
    log_file.parent.mkdir(parents=True, exist_ok=True)
    log_file.write_text("t [INFO] x: started\nt [WARNING] x: careful\nt [ERROR] x: broken\n", encoding="utf-8")
    assert len(client.get("/api/maintenance/logs").get_json()["lines"]) == 3
    assert client.get("/api/maintenance/logs?level=warning").get_json()["lines"] == ["t [WARNING] x: careful", "t [ERROR] x: broken"]
