import datetime as dt
from decimal import Decimal

import pandas as pd
import pytest

from dataforge.core.types import (
    convert_frame,
    convert_value,
    normalize_sql_type,
    profile_column,
    text_length_limit,
    to_text,
    type_family,
)


@pytest.mark.parametrize("raw, expected", [
    ("nvarchar(max)", "NVARCHAR(MAX)"),
    (" decimal( 18 , 2 ) ", "DECIMAL(18,2)"),
    ("int", "INT"),
    ("varchar(8000)", "VARCHAR(8000)"),
    ("datetime2", "DATETIME2"),
])
def test_normalize_sql_type(raw, expected):
    assert normalize_sql_type(raw) == expected


@pytest.mark.parametrize("raw", [
    "INT; DROP TABLE x", "NVARCHAR(5000)", "DECIMAL(40,2)", "DECIMAL(5,6)", "XML", "", "INT NOT NULL",
])
def test_normalize_sql_type_rejects_anything_else(raw):
    with pytest.raises(ValueError):
        normalize_sql_type(raw)


def test_type_family_and_length():
    assert type_family("nvarchar(255)") == "text" and text_length_limit("nvarchar(255)") == 255
    assert type_family("DECIMAL(18,2)") == "decimal" and text_length_limit("NVARCHAR(MAX)") is None
    assert type_family("uniqueidentifier") == "other"


def profile(values, **kw):
    return profile_column(pd.Series(values, dtype=object), **kw)


@pytest.mark.parametrize("values, sql_type, detected", [
    (["1", "2", None, "300"], "INT", "int"),
    ([1, 2, 3_000_000_000], "BIGINT", "int"),
    (["01234", "56789"], "NVARCHAR(MAX)", "text"),           # leading zero: an identifier, not a number
    (["1234567890123456789"], "NVARCHAR(MAX)", "text"),      # too long for BIGINT: phone/card numbers
    (["1.5", "20", "3.25"], "DECIMAL(18,2)", "decimal"),
    ([0.1, 2.5], "DECIMAL(18,1)", "decimal"),
    (["true", "No", "YES"], "BIT", "bit"),
    (["2024-01-02", "2024-12-31"], "DATE", "date"),
    ([dt.datetime(2024, 1, 2), dt.datetime(2024, 1, 3, 9, 30)], "DATETIME2", "datetime"),
    (["12:30", "08:00:15"], "TIME", "time"),
    (["1", "abc"], "NVARCHAR(MAX)", "text"),
    ([None, None], "NVARCHAR(MAX)", "empty"),
])
def test_profile_detects_types(values, sql_type, detected):
    p = profile(values)
    assert (p.sql_type, p.detected) == (sql_type, detected)


def test_profile_text_mode_and_fitted_sizes():
    assert profile(["1", "2"], column_types="text").sql_type == "NVARCHAR(MAX)"
    assert profile(["abc", "a" * 80], text_size="fit").sql_type == "NVARCHAR(100)"
    assert profile(["x" * 5000], text_size="fit").sql_type == "NVARCHAR(MAX)"
    p = profile(["a", None, "abcd"])
    assert (p.max_length, p.nulls) == (4, 1)


def test_to_text():
    assert to_text(1001.0) == "1001"
    assert to_text(0.1) == "0.1"
    assert to_text(dt.datetime(2024, 1, 2)) == "2024-01-02"
    assert to_text(dt.datetime(2024, 1, 2, 9, 5)) == "2024-01-02 09:05:00"
    assert to_text(True) == "TRUE"


@pytest.mark.parametrize("value, sql_type, expected", [
    ("12", "INT", 12),
    ("12.0", "INT", 12),
    ("1,234", "INT", 1234),
    (12.0, "BIGINT", 12),
    ("1.25", "DECIMAL(18,2)", Decimal("1.25")),
    ("yes", "BIT", True),
    ("0", "BIT", False),
    ("2024-01-02", "DATE", dt.date(2024, 1, 2)),
    (dt.datetime(2024, 1, 2, 10), "DATE", dt.date(2024, 1, 2)),
    ("2024-01-02 10:30:00.1234567", "DATETIME2", dt.datetime(2024, 1, 2, 10, 30, 0, 123456)),
    (1001.0, "nvarchar(50)", "1001"),
    (None, "INT", None),
])
def test_convert_value(value, sql_type, expected):
    assert convert_value(value, sql_type) == expected


def test_values_that_dont_convert_are_left_for_sql_server_to_reject():
    assert convert_value("abc", "INT") == "abc"
    assert convert_value("31/12/2024", "DATE") == "31/12/2024"
    assert convert_value("x", "uniqueidentifier") == "x"


def test_convert_frame_only_touches_listed_columns():
    df = pd.DataFrame({"n": ["1", "2"], "t": ["a", "b"]}, dtype=object)
    out = convert_frame(df, {"n": "INT"})
    assert out["n"].tolist() == [1, 2] and out["t"].tolist() == ["a", "b"]
    assert df["n"].tolist() == ["1", "2"]  # the input is not modified
