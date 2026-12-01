import time

import pytest

from dataforge.config import DatabaseConfig, Settings
from dataforge.services import ImportService
from dataforge.web import create_app

HEADERS = {"X-Requested-With": "fetch"}
DB = DatabaseConfig(server="db01", name="crm", user="app", password="s3cret-pw")


@pytest.fixture
def make_client(tables, client_factory, tmp_path):
    def make(database=DB, url_prefix=""):
        settings = Settings(database=database, instance_dir=tmp_path / "instance", log_dir=tmp_path / "logs",
                            url_prefix=url_prefix)
        app = create_app(settings, importer=ImportService(client_factory))
        app.testing = True
        return app.test_client()

    tables["dbo.Contacts"] = {"columns": [("Email", "nvarchar(255)"), ("FirstName", "nvarchar(100)")], "rows": []}
    return make


@pytest.fixture
def client(make_client):
    return make_client()


def upload(client, path):
    with open(path, "rb") as f:
        return client.post("/api/uploads", data={"file": (f, path.name)}, headers=HEADERS)


def wait_for(client, job_id):
    for _ in range(200):
        job = client.get(f"/api/imports/{job_id}").get_json()
        if job["finished"]:
            return job
        time.sleep(0.02)
    raise AssertionError("job did not finish")


@pytest.mark.parametrize("path", ["/", "/history", "/settings", "/healthz"])
def test_pages_render_without_leaking_the_password(client, path):
    res = client.get(path)
    assert res.status_code == 200
    assert "s3cret-pw" not in res.get_data(as_text=True)


@pytest.mark.parametrize("path, mimetype", [
    ("/static/js/import.js", "text/javascript"),
    ("/static/css/app.css", "text/css"),
    ("/static/img/dataforge.svg", "image/svg+xml"),
])
def test_static_files_have_correct_mime_types(client, path, mimetype):
    # Windows' registry can map .js to text/plain, which breaks <script type="module">.
    assert client.get(path).mimetype == mimetype


def test_settings_page_shows_config(client):
    html = client.get("/settings").get_data(as_text=True)
    assert "db01" in html and "DB_PASSWORD" in html and "set" in html


def test_test_connection(client):
    res = client.post("/api/settings/test-connection", headers=HEADERS).get_json()
    assert res["ok"] and res["info"]["database"] == "testdb"


def test_post_without_fetch_header_is_rejected(client, contacts_csv):
    with open(contacts_csv, "rb") as f:
        assert client.post("/api/uploads", data={"file": (f, "contacts.csv")}).status_code == 403


def test_rejects_unsupported_file(client, tmp_path):
    bad = tmp_path / "evil.exe"
    bad.write_bytes(b"MZ")
    res = upload(client, bad)
    assert res.status_code == 400 and "Unsupported" in res.get_json()["error"]


def test_bad_upload_id_is_404(client):
    res = client.post("/api/analyze", json={"upload_id": "../../.env", "table_name": "x"}, headers=HEADERS)
    assert res.status_code == 404


def test_full_flow_into_existing_table_is_recorded_in_history(client, tables, contacts_csv):
    up = upload(client, contacts_csv).get_json()
    assert up["total_rows"] == 3 and up["preview"]["rows"][0][0] == "Asha"

    # A bare table name gets the default schema.
    analysis = client.post("/api/analyze", json={"upload_id": up["upload_id"], "table_name": "Contacts"}, headers=HEADERS).get_json()
    assert analysis["table_name"] == "dbo.Contacts" and analysis["table_exists"]
    assert analysis["suggestions"]["email"]["exact"]

    mapping = {"first_name": "FirstName", "email": "Email", "phone": None, "company_name": None}
    res = client.post("/api/imports", json={"upload_id": up["upload_id"], "table_name": "Contacts", "mode": "append", "mapping": mapping}, headers=HEADERS)
    assert res.status_code == 202
    job = wait_for(client, res.get_json()["job_id"])
    assert job["state"] == "succeeded" and job["rows_imported"] == 3
    assert tables["dbo.Contacts"]["rows"][0] == {"FirstName": "Asha", "Email": "asha@example.com"}

    # The upload is deleted after a successful import…
    again = client.post("/api/analyze", json={"upload_id": up["upload_id"], "table_name": "Contacts"}, headers=HEADERS)
    assert again.status_code == 404
    # …and the import is in the history.
    entries = client.get("/api/history").get_json()["entries"]
    assert entries[0]["table_name"] == "dbo.Contacts" and entries[0]["rows_imported"] == 3
    assert entries[0]["file_name"] == "contacts.csv"


def test_failed_job_keeps_upload_for_retry(client, tables, contacts_csv):
    up = upload(client, contacts_csv).get_json()
    res = client.post("/api/imports", json={"upload_id": up["upload_id"], "table_name": "dbo.Contacts"}, headers=HEADERS)
    job = wait_for(client, res.get_json()["job_id"])
    assert job["state"] == "failed" and "mapping is required" in job["error"]

    res = client.post("/api/imports", json={"upload_id": up["upload_id"], "table_name": "dbo.Fresh"}, headers=HEADERS)
    job = wait_for(client, res.get_json()["job_id"])
    assert job["state"] == "succeeded" and job["table_created"]
    assert len(tables["dbo.Fresh"]["rows"]) == 3


def test_without_database_the_api_explains(make_client, contacts_csv):
    client = make_client(DatabaseConfig())
    assert "No database connected" in client.get("/").get_data(as_text=True)
    res = client.get("/api/tables")
    assert res.status_code == 503 and ".env" in res.get_json()["error"]
    # Previewing a file still works.
    assert upload(client, contacts_csv).status_code == 200


def test_new_table_import_can_exclude_columns(client, tables, contacts_csv):
    up = upload(client, contacts_csv).get_json()
    mapping = {"first_name": "first_name", "email": "email", "phone": None, "company_name": None}
    res = client.post("/api/imports", json={"upload_id": up["upload_id"], "table_name": "Leads", "mapping": mapping}, headers=HEADERS)
    job = wait_for(client, res.get_json()["job_id"])
    assert job["state"] == "succeeded" and job["table_created"]
    assert [c for c, _ in tables["dbo.Leads"]["columns"]] == ["first_name", "email"]


def test_served_under_a_url_prefix(make_client):
    client = make_client(url_prefix="/dataforge")
    html = client.get("/dataforge/").get_data(as_text=True)
    # Links, assets and the API root all carry the prefix.
    assert 'href="/dataforge/static/css/app.css' in html
    assert 'href="/dataforge/history"' in html
    assert 'data-root="/dataforge"' in html
    assert client.get("/dataforge/healthz").get_json()["status"] == "ok"
    assert client.get("/DataForge/api/history").status_code == 200  # IIS paths are case-insensitive
    # A proxy that already stripped the prefix still works.
    assert client.get("/healthz").status_code == 200
