from datetime import datetime

import pandas as pd
import pytest

from dataforge.core.cleaning import clean_dataframe, prepare_dataframe, sanitize_column_name, unique_column_names
from dataforge.core.column_matching import (
    auto_match_columns,
    find_duplicate_targets,
    validate_mapping,
)
from dataforge.core.file_reader import count_rows, is_supported, read_file


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("First Name", "first_name"),
        ("  E-mail Address ", "email_address"),
        ("Phone #", "phone_"),
        (2024, "2024"),
    ],
)
def test_sanitize_column_name(raw, expected):
    assert sanitize_column_name(raw) == expected


def test_unique_column_names():
    assert unique_column_names(["Email", "E-mail", "#", "# Employees", "!!"]) == [
        "email", "email_2", "column_3", "_employees", "column_5",
    ]


def test_clean_dataframe_strips_text_phone_prefix_and_nulls():
    df = pd.DataFrame({"name": [" Asha ", None], "phone": ["Ph: 98765", "PH:1"], "when": pd.to_datetime(["2024-01-02", None])})
    out = clean_dataframe(df)
    assert out["name"].tolist() == ["Asha", None]
    assert out["phone"].tolist() == ["98765", "1"]
    assert out["when"].iloc[1] is None
    assert out["when"].iloc[0] == datetime(2024, 1, 2)


def test_read_csv_and_xlsx(tmp_path, contacts_csv):
    xlsx = tmp_path / "contacts.xlsx"
    pd.read_csv(contacts_csv).to_excel(xlsx, index=False)

    for path in (contacts_csv, xlsx):
        assert len(read_file(path)) == 3
        assert len(read_file(path, preview_rows=2)) == 2
        assert count_rows(path) == 3


def test_unsupported_format(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_text("x")
    assert not is_supported(path)
    with pytest.raises(ValueError):
        read_file(path)


def test_prepare_dataframe(contacts_csv):
    df = prepare_dataframe(read_file(contacts_csv))
    assert list(df.columns) == ["first_name", "email", "phone", "company_name"]
    assert df["phone"].tolist() == ["98765", "12345", "55555"]


def test_auto_match_exact_then_fuzzy():
    matches = auto_match_columns(["email", "company_name", "zzz"], ["Email", "CompanyName", "City"])
    assert matches["email"].exact and matches["email"].column == "Email"
    assert not matches["company_name"].exact and matches["company_name"].column == "CompanyName"
    assert matches["company_name"].label.startswith("Fuzzy ")
    assert "zzz" not in matches


def test_mapping_validation():
    assert find_duplicate_targets({"a": "x", "b": "x", "c": None, "d": "y"}) == ["x"]
    validate_mapping({"a": "x", "b": None}, ["x", "y"])
    with pytest.raises(ValueError, match="Duplicate"):
        validate_mapping({"a": "x", "b": "x"}, ["x"])
    with pytest.raises(ValueError, match="don't exist"):
        validate_mapping({"a": "nope"}, ["x"])
