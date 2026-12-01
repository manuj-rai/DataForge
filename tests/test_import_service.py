import pytest

from dataforge.services import ImportListener, ImportMode, ImportRequest, ImportService, qualify_table_name
from tests.conftest import FakeSqlClient


class RecordingListener(ImportListener):
    def __init__(self):
        self.statuses, self.logs, self.progress = [], [], []

    def on_status(self, message, kind):
        self.statuses.append((message, kind.value))

    def on_log(self, message, level):
        self.logs.append((level, message))

    def on_progress(self, done, total):
        self.progress.append((done, total))


def test_qualify_table_name():
    assert qualify_table_name("Contacts") == "dbo.Contacts"
    assert qualify_table_name(" Contacts ", "staging") == "staging.Contacts"
    assert qualify_table_name("crm.Contacts", "staging") == "crm.Contacts"


def test_creates_missing_table(tables, client_factory, contacts_csv):
    listener = RecordingListener()
    result = ImportService(client_factory).run(ImportRequest(str(contacts_csv), "dbo.New"), listener)

    assert result.rows_imported == 3 and result.table_created
    assert [c for c, _ in tables["dbo.New"]["columns"]] == ["first_name", "email", "phone", "company_name"]
    assert tables["dbo.New"]["rows"][0]["first_name"] == "Asha"
    assert listener.statuses[-1][1] == "success"
    assert listener.progress[-1] == (3, 3)


def test_existing_table_applies_mapping_and_appends(tables, client_factory, contacts_csv):
    tables["dbo.Contacts"] = {"columns": [("Email", "nvarchar(255)"), ("Name", "nvarchar(100)")], "rows": [{"Email": "old"}]}
    mapping = {"first_name": "Name", "email": "Email", "phone": None, "company_name": None}

    result = ImportService(client_factory).run(ImportRequest(str(contacts_csv), "dbo.Contacts", mapping=mapping))

    assert result.rows_imported == 3 and not result.table_created
    rows = tables["dbo.Contacts"]["rows"]
    assert len(rows) == 4
    assert rows[1] == {"Name": "Asha", "Email": "asha@example.com"}


def test_replace_truncates_first(tables, client_factory, contacts_csv):
    tables["dbo.Contacts"] = {"columns": [("email", "nvarchar(255)")], "rows": [{"email": "old"}]}
    ImportService(client_factory).run(
        ImportRequest(str(contacts_csv), "dbo.Contacts", ImportMode.REPLACE, {"email": "email"})
    )
    assert [r["email"] for r in tables["dbo.Contacts"]["rows"]] == ["asha@example.com", "ravi@example.com", None]


def test_failed_replace_keeps_original_rows(tables, contacts_csv):
    tables["dbo.Contacts"] = {"columns": [("email", "int")], "rows": [{"email": 1}, {"email": 2}]}
    service = ImportService(lambda: FakeSqlClient(tables, fail_insert=True))

    with pytest.raises(RuntimeError, match="Conversion failed"):
        service.run(ImportRequest(str(contacts_csv), "dbo.Contacts", ImportMode.REPLACE, {"email": "email"}))
    assert tables["dbo.Contacts"]["rows"] == [{"email": 1}, {"email": 2}]


@pytest.mark.parametrize(
    "mapping, error",
    [
        (None, "mapping is required"),
        ({"first_name": "email", "email": "email"}, "Duplicate"),
        ({"email": "nope"}, "don't exist"),
        ({"email": None}, "No columns are mapped"),
    ],
)
def test_invalid_mapping_writes_nothing(tables, client_factory, contacts_csv, mapping, error):
    tables["dbo.Contacts"] = {"columns": [("email", "nvarchar(255)")], "rows": []}
    with pytest.raises(ValueError, match=error):
        ImportService(client_factory).run(ImportRequest(str(contacts_csv), "dbo.Contacts", mapping=mapping))
    assert tables["dbo.Contacts"]["rows"] == []


def test_analyze_suggests_columns(tables, client_factory, contacts_csv):
    tables["dbo.Contacts"] = {"columns": [("Email", "nvarchar(255)"), ("FirstName", "nvarchar(100)")], "rows": []}
    service = ImportService(client_factory)

    analysis = service.analyze(str(contacts_csv), "dbo.Contacts", fuzzy_threshold=0.65)
    assert analysis.exists
    assert analysis.suggestions["email"].exact
    assert analysis.suggestions["first_name"].column == "FirstName"

    assert not service.analyze(str(contacts_csv), "dbo.Missing", 0.65).exists
