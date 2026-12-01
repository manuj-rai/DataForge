import pandas as pd
import pytest


class FakeSqlClient:
    """In-memory stand-in for SqlServerClient, with SQL Server's transactional TRUNCATE semantics.

    ``tables``: {"schema.table": {"columns": [(name, type)], "rows": [dict, ...]}}
    """

    def __init__(self, tables, fail_insert: bool = False):
        self.tables = tables
        self.fail_insert = fail_insert
        self._uncommitted_truncate = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self._rollback()

    def server_info(self):
        return {"server": "FAKE", "database": "testdb", "login": "tester", "version": "16.0", "edition": "Fake"}

    def table_exists(self, name):
        return name in self.tables

    def get_existing_columns(self, name):
        return list(self.tables[name]["columns"])

    def get_all_tables(self):
        return sorted(self.tables)

    def create_table(self, name, df):
        self.tables[name] = {"columns": [(c, "nvarchar(MAX)") for c in df.columns], "rows": []}

    def truncate_table(self, name, commit=True):
        if not commit:
            self._uncommitted_truncate = (name, list(self.tables[name]["rows"]))
        self.tables[name]["rows"].clear()

    def insert_data(self, name, df, progress_callback=None, row_fallback=True):
        if self.fail_insert:
            self._rollback()
            raise RuntimeError("Conversion failed when converting the nvarchar value 'abc' to data type int.")
        self.tables[name]["rows"].extend(df.to_dict("records"))
        self._uncommitted_truncate = None  # committed
        if progress_callback:
            progress_callback(len(df), len(df))
        return 0

    def _rollback(self):
        if self._uncommitted_truncate:
            name, rows = self._uncommitted_truncate
            self.tables[name]["rows"] = rows
            self._uncommitted_truncate = None


@pytest.fixture
def tables():
    return {}


@pytest.fixture
def client_factory(tables):
    return lambda: FakeSqlClient(tables)


@pytest.fixture
def contacts_csv(tmp_path):
    path = tmp_path / "contacts.csv"
    pd.DataFrame(
        {
            "First Name": [" Asha ", "Ravi", "Meera"],
            "Email": ["asha@example.com", "ravi@example.com", None],
            "Phone": ["Ph: 98765", "ph:12345", "55555"],
            "Company Name": ["A Ltd", "B Ltd", "C Ltd"],
        }
    ).to_csv(path, index=False)
    return path
