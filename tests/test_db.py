import math

import numpy as np
import pandas as pd

from dataforge.db.sql_server import qualified_table_name, quote_identifier, split_table_name, to_db_value


def test_split_and_quote_table_names():
    assert split_table_name("Contacts") == ("dbo", "Contacts")
    assert split_table_name("crm.Contacts") == ("crm", "Contacts")
    assert qualified_table_name("crm.Contacts") == "[crm].[Contacts]"
    # A closing bracket can't break out of the quoted identifier.
    assert quote_identifier("x]; DROP TABLE y; --") == "[x]]; DROP TABLE y; --]"


def test_to_db_value():
    assert to_db_value(np.int64(5)) == 5 and type(to_db_value(np.int64(5))) is int
    assert to_db_value(np.float64(1.5)) == 1.5
    assert to_db_value(np.float64("nan")) is None
    assert to_db_value(math.nan) is None
    assert to_db_value(pd.NaT) is None
    assert to_db_value(np.bool_(True)) is True
    assert to_db_value(pd.Timestamp("2024-01-02")).year == 2024
    assert to_db_value("text") == "text"


from dataforge.db.sql_server import SqlServerClient, _format_sql_type, short_error  # noqa: E402


def test_nvarchar_length_is_shown_in_characters():
    # sys.columns.max_length counts bytes; nvarchar uses two per character.
    assert _format_sql_type("nvarchar", 510, 0, 0) == "nvarchar(255)"
    assert _format_sql_type("varchar", 255, 0, 0) == "varchar(255)"
    assert _format_sql_type("nvarchar", -1, 0, 0) == "nvarchar(MAX)"
    assert _format_sql_type("decimal", 9, 18, 2) == "decimal(18,2)"


def test_short_error_strips_odbc_noise():
    e = Exception("22018", "[22018] [Microsoft][ODBC Driver 17 for SQL Server][SQL Server]Conversion failed when "
                           "converting the nvarchar value 'abc' to data type int. (245) (SQLExecDirectW)")
    assert short_error(e) == "Conversion failed when converting the nvarchar value 'abc' to data type int."


class FakeCursor:
    """Rejects any row whose first value is 'bad' (and so any batch containing one)."""

    fast_executemany = False

    def __init__(self, conn):
        self.conn = conn

    def executemany(self, sql, rows):
        if any(r[0] == "bad" for r in rows):
            raise RuntimeError("22018", "[22018] [SQL Server]Conversion failed (245) (SQLExecDirectW)")  # like pyodbc.Error
        self.conn.pending.extend(rows)

    def execute(self, sql, row):
        self.executemany(sql, [row])


class FakeConnection:
    def __init__(self):
        self.pending, self.committed, self.commits = [], [], 0

    def commit(self):
        self.committed.extend(self.pending)
        self.pending.clear()
        self.commits += 1

    def rollback(self):
        self.pending.clear()


def client_with_fake_connection():
    client = SqlServerClient("unused")
    client.conn = FakeConnection()
    client.cursor = FakeCursor(client.conn)
    return client


def test_append_inserts_in_chunks_and_skips_only_rejected_rows():
    client = client_with_fake_connection()
    df = pd.DataFrame({"v": ["a", "b", "bad", "c", "d"]})
    progress, errors = [], []
    failed = client.insert_data("dbo.T", df, progress_callback=lambda d, t: progress.append(d),
                                error_callback=lambda i, m: errors.append((i, m)), chunk_rows=2)
    assert failed == 1 and [r[0] for r in client.conn.committed] == ["a", "b", "c", "d"]
    assert progress == [2, 4, 5]
    assert errors == [(2, "Conversion failed")]


def test_replace_commits_once_and_rolls_everything_back_on_error():
    client = client_with_fake_connection()
    assert client.insert_data("dbo.T", pd.DataFrame({"v": ["a", "b", "c"]}), row_fallback=False, chunk_rows=2) == 0
    assert client.conn.commits == 1 and len(client.conn.committed) == 3

    client = client_with_fake_connection()
    try:
        client.insert_data("dbo.T", pd.DataFrame({"v": ["a", "b", "bad"]}), row_fallback=False, chunk_rows=2)
        raise AssertionError("expected the insert to fail")
    except RuntimeError:
        pass
    assert client.conn.committed == [] and client.conn.commits == 0


def test_empty_frame_inserts_nothing():
    client = client_with_fake_connection()
    assert client.insert_data("dbo.T", pd.DataFrame({"v": []})) == 0


def test_new_table_names_need_both_parts():
    client = client_with_fake_connection()
    for bad in (".Contacts", "dbo.", "a.b.c", "x;drop"):
        try:
            client.create_table(bad, pd.DataFrame({"a": [1]}))
            raise AssertionError(bad)
        except ValueError:
            pass


def test_default_chunks_give_steady_progress():
    client = client_with_fake_connection()
    progress = []
    client.insert_data("dbo.T", pd.DataFrame({"v": [f"r{i}" for i in range(100_000)]}),
                       progress_callback=lambda d, t: progress.append(d))
    assert len(progress) == 40 and progress[-1] == 100_000          # 2,500-row batches

    progress.clear()
    client.insert_data("dbo.T", pd.DataFrame({"v": ["x"] * 1200}), progress_callback=lambda d, t: progress.append(d))
    assert progress == [500, 1000, 1200]                              # never smaller than 500 rows


def test_row_by_row_retry_reports_progress_inside_the_batch():
    client = client_with_fake_connection()
    progress = []
    values = ["bad"] + [f"r{i}" for i in range(349)]
    client.insert_data("dbo.T", pd.DataFrame({"v": values}), progress_callback=lambda d, t: progress.append(d), chunk_rows=350)
    assert progress == [100, 200, 300, 350]
