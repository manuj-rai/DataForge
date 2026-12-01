"""How files are read and cleaned: text fidelity, encodings, delimiters, sheets, NULL markers."""

import pandas as pd

from dataforge.config import read_env_file
from dataforge.core.cleaning import prepare_dataframe, sanitize_column_name
from dataforge.core.column_matching import auto_match_columns, find_duplicate_targets
from dataforge.core.file_reader import ReadOptions, detect_delimiter, list_sheets, read_file
from dataforge.env_file import update_env_file


def load(path, **options):
    return prepare_dataframe(read_file(path, options=ReadOptions(**options)))


def test_csv_cells_are_read_as_written(tmp_path):
    path = tmp_path / "a.csv"
    path.write_text("zip,customer_id,country\n01234,1001,NA\n,,  \n", encoding="utf-8")
    df = load(path)
    assert df["zip"].tolist() == ["01234", None]
    assert df["customer_id"].tolist() == ["1001", None]       # not 1001.0
    assert df["country"].tolist() == ["NA", None]              # Namibia, not NULL; blanks are NULL


def test_csv_encoding_falls_back_to_windows_1252(tmp_path):
    path = tmp_path / "excel-export.csv"
    path.write_bytes("name,city\nJosé,Zürich\n".encode("cp1252"))
    assert load(path)["city"].tolist() == ["Zürich"]


def test_csv_utf8_bom_is_ignored(tmp_path):
    path = tmp_path / "bom.csv"
    path.write_bytes("﻿name\nAsha\n".encode("utf-8"))
    assert list(load(path).columns) == ["name"]


def test_csv_delimiter_is_detected_or_forced(tmp_path):
    path = tmp_path / "semi.csv"
    path.write_text("name;email\nAsha;a@x.com\n", encoding="utf-8")
    assert list(load(path).columns) == ["name", "email"]
    assert list(load(path, delimiter=",").columns) == ["nameemail"]
    assert detect_delimiter("a\tb\tc") == "\t" and detect_delimiter("single") == ","


def test_excel_whole_numbers_with_blanks_stay_whole(tmp_path):
    path = tmp_path / "b.xlsx"
    pd.DataFrame({"mobile": [9876543210, None, 9123456789], "price": [1.5, None, 2.0]}).to_excel(path, index=False)
    df = load(path)
    assert df["mobile"].tolist() == [9876543210, None, 9123456789]
    assert df["price"].tolist() == [1.5, None, 2.0]


def test_excel_sheets(tmp_path):
    path = tmp_path / "book.xlsx"
    with pd.ExcelWriter(path) as writer:
        pd.DataFrame({"a": [1]}).to_excel(writer, sheet_name="Summary", index=False)
        pd.DataFrame({"name": ["x", "y"]}).to_excel(writer, sheet_name="Data", index=False)
    assert list_sheets(path) == ["Summary", "Data"]
    assert list(load(path).columns) == ["a"]
    assert load(path, sheet="Data")["name"].tolist() == ["x", "y"]


def test_extra_null_values():
    df = prepare_dataframe(pd.DataFrame({"x": ["NULL", "n/a", "-", "keep"]}), null_values=("null", "n/a", "-"))
    assert df["x"].tolist() == [None, None, None, "keep"]


def test_column_names_keep_accented_letters():
    assert sanitize_column_name("Città") == "citta"
    assert sanitize_column_name("Prénom") == "prenom"


def test_suggestions_never_reuse_a_table_column():
    matches = auto_match_columns(["email", "email_2", "first_name"], ["Email", "FirstName"], threshold=0.65)
    assert matches["email"].column == "Email" and "email_2" not in matches
    assert find_duplicate_targets({k: m.column for k, m in matches.items()}) == []


# ── .env editing ───────────────────────────────────────

def test_update_env_file_keeps_comments_and_order(tmp_path):
    env = tmp_path / ".env"
    env.write_text("# Database\nDB_SERVER=old\n\n# Imports\nDEFAULT_SCHEMA=dbo\nDB_SERVER=dupe\n", encoding="utf-8")
    update_env_file(env, {"DB_SERVER": "sql01", "DEFAULT_SCHEMA": None, "LOG_LEVEL": "debug"})
    assert env.read_text(encoding="utf-8") == "# Database\nDB_SERVER=sql01\n\n# Imports\n\nLOG_LEVEL=debug\n"


def test_update_env_file_round_trips_awkward_values(tmp_path):
    env = tmp_path / ".env"
    values = {
        "DB_PASSWORD": 'p@ss w#rd "q" \\n ${HOME} \'x\'',
        "NULL_VALUES": "NULL, N/A",
        "DB_SERVER": r"sql01\INSTANCE,1433",
        "EMPTY": "",
    }
    update_env_file(env, values)
    assert read_env_file(env) == values
