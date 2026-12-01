"""SQL Server column types: detect them from the data, validate user choices, convert values to fit.

Values here are cleaned cell values: None, str, int, float, bool, datetime, date, time or Decimal.
"""

import datetime as dt
import numbers
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

import pandas as pd

# Offered in the type picker for new columns (any other allowed type can still be sent by the API).
COMMON_TYPES = (
    "NVARCHAR(MAX)", "NVARCHAR(255)", "NVARCHAR(50)",
    "INT", "BIGINT", "DECIMAL(18,2)", "FLOAT", "BIT",
    "DATE", "DATETIME2", "TIME",
)

_TYPE_PATTERN = re.compile(
    r"^(?:(?P<simple>INT|BIGINT|SMALLINT|TINYINT|BIT|FLOAT|REAL|DATE|DATETIME2|DATETIME|SMALLDATETIME|TIME|MONEY"
    r"|UNIQUEIDENTIFIER)"
    r"|(?P<text>NVARCHAR|VARCHAR|NCHAR|CHAR)\((?P<len>MAX|\d{1,4})\)"
    r"|(?P<dec>DECIMAL|NUMERIC)\((?P<p>\d{1,2}),(?P<s>\d{1,2})\))$"
)

_FAMILIES = {
    **dict.fromkeys(("nvarchar", "varchar", "nchar", "char", "text", "ntext", "sysname"), "text"),
    **dict.fromkeys(("int", "bigint", "smallint", "tinyint"), "int"),
    **dict.fromkeys(("decimal", "numeric", "money", "smallmoney"), "decimal"),
    **dict.fromkeys(("float", "real"), "float"),
    "bit": "bit",
    "date": "date",
    **dict.fromkeys(("datetime", "datetime2", "smalldatetime"), "datetime"),
    "time": "time",
}

_INT_TEXT = re.compile(r"^[+-]?\d+$")
_DECIMAL_TEXT = re.compile(r"^[+-]?(?:\d+\.\d*|\.\d+|\d+)$")
_DATE_TEXT = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DATETIME_TEXT = re.compile(r"^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?$")
_TIME_TEXT = re.compile(r"^\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?$")
_TRUE = {"true", "yes", "y", "1"}
_FALSE = {"false", "no", "n", "0"}
_TEXT_SIZES = (50, 100, 255, 500, 1000, 4000)
_INT_MAX = 2**31 - 1
_BIGINT_MAX = 2**63 - 1
_SAFE_FLOAT_INT = 2**53


# ── Type names ───────────────────────────────────

def normalize_sql_type(value) -> str:
    """'nvarchar( max )' -> 'NVARCHAR(MAX)'. Raises ValueError for anything not on the allow-list."""
    text = re.sub(r"\s+", "", str(value)).upper()
    match = _TYPE_PATTERN.match(text)
    if not match:
        raise ValueError(f"Unsupported column type: {value!r}")
    if match["text"]:
        length = match["len"]
        if length != "MAX":
            limit = 4000 if match["text"].startswith("N") else 8000
            if not 1 <= int(length) <= limit:
                raise ValueError(f"{match['text']} length must be between 1 and {limit}, got {length}")
            length = str(int(length))
        return f"{match['text']}({length})"
    if match["dec"]:
        precision, scale = int(match["p"]), int(match["s"])
        if not (1 <= precision <= 38 and 0 <= scale <= precision):
            raise ValueError(f"{match['dec']}({precision},{scale}) needs 1 ≤ precision ≤ 38 and 0 ≤ scale ≤ precision")
        return f"{match['dec']}({precision},{scale})"
    return match["simple"]


def type_family(sql_type: str) -> str:
    """'nvarchar(255)' -> 'text', 'DECIMAL(18,2)' -> 'decimal'; unknown types -> 'other'."""
    match = re.match(r"\s*([A-Za-z0-9_]+)", str(sql_type))
    return _FAMILIES.get(match.group(1).lower(), "other") if match else "other"


def text_length_limit(sql_type: str) -> int | None:
    """'nvarchar(50)' -> 50; MAX, non-text and unknown types -> None."""
    match = re.match(r"\s*n?(?:var)?char\((\d+)\)", str(sql_type), re.IGNORECASE)
    return int(match.group(1)) if match else None


# ── Text form of a value ─────────────────────────

def to_text(value) -> str | None:
    """How a value is written into a text column: whole floats without '.0', dates without a midnight time."""
    if value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, numbers.Integral):
        return str(int(value))
    if isinstance(value, float):
        if value.is_integer() and abs(value) < _SAFE_FLOAT_INT:
            return str(int(value))
        return repr(value)
    if isinstance(value, dt.datetime):
        if value.time() == dt.time(0) and value.tzinfo is None:
            return value.date().isoformat()
        return value.isoformat(sep=" ")
    if isinstance(value, (dt.date, dt.time)):
        return value.isoformat()
    return str(value)


# ── Detection ────────────────────────────────────

@dataclass(frozen=True)
class ColumnProfile:
    sql_type: str     # suggested type for a new column
    detected: str     # what the data looks like: text, int, decimal, float, bit, date, datetime, time, empty
    max_length: int   # longest value, as text
    nulls: int


def _kind(value) -> str:
    if isinstance(value, bool):
        return "bit"
    if isinstance(value, numbers.Integral):
        return "int"
    if isinstance(value, float):
        return "int" if value.is_integer() and abs(value) < _SAFE_FLOAT_INT else "decimal"
    if isinstance(value, Decimal):
        return "decimal"
    if isinstance(value, dt.datetime):
        return "date" if value.time() == dt.time(0) else "datetime"
    if isinstance(value, dt.date):
        return "date"
    if isinstance(value, dt.time):
        return "time"
    if not isinstance(value, str):
        return "text"
    if _INT_TEXT.match(value):
        digits = value.lstrip("+-")
        # Leading zeros (ZIP codes, IDs) and very long digit strings (phone, card numbers) stay text.
        if (len(digits) > 1 and digits[0] == "0") or len(digits) > 18:
            return "text"
        return "int"
    if _DECIMAL_TEXT.match(value):
        return "decimal"
    lower = value.lower()
    if lower in ("true", "false", "yes", "no"):
        return "bit"
    if _DATE_TEXT.match(value) and _parses(dt.date.fromisoformat, value):
        return "date"
    if _DATETIME_TEXT.match(value) and _parse_datetime(value) is not None:
        return "datetime"
    if _TIME_TEXT.match(value) and _parse_time(value) is not None:
        return "time"
    return "text"


def _parses(parse, value) -> bool:
    try:
        parse(value)
        return True
    except ValueError:
        return False


def _decimal_shape(values) -> tuple[int, int]:
    """(integer digits, scale) large enough for every value."""
    int_digits, scale = 1, 0
    for value in values:
        try:
            sign, digits, exponent = Decimal(to_text(value)).as_tuple()
        except (InvalidOperation, TypeError):
            continue
        if not isinstance(exponent, int):  # NaN / Infinity
            continue
        scale = max(scale, -exponent)
        int_digits = max(int_digits, len(digits) + exponent)
    return int_digits, scale


def _int_type(values) -> str:
    biggest = max(abs(int(float(v) if isinstance(v, float) else v)) for v in values)
    return "INT" if biggest <= _INT_MAX else "BIGINT" if biggest <= _BIGINT_MAX else "DECIMAL(38,0)"


def _text_type(max_length: int, text_size: str) -> str:
    if text_size == "fit":
        size = next((s for s in _TEXT_SIZES if s >= max_length), None)
        if size:
            return f"NVARCHAR({size})"
    return "NVARCHAR(MAX)"


def profile_column(series: pd.Series, column_types: str = "infer", text_size: str = "max") -> ColumnProfile:
    """Suggest a SQL type for a new column from all of its values."""
    all_values = series.tolist()
    # Each distinct value is examined once; the type is kept with it so True and 1 stay apart.
    distinct = list({(type(v), v): v for v in all_values if v is not None}.values())
    nulls = sum(v is None for v in all_values)
    max_length = max((len(to_text(v)) for v in distinct), default=0)
    text_type = _text_type(max_length, text_size)
    if not distinct:
        return ColumnProfile(text_type, "empty", 0, nulls)

    kinds: set[str] = set()
    for value in distinct:
        kinds.add(_kind(value))
        if "text" in kinds:  # one text value makes it a text column; no need to look further
            break
    values = distinct
    if kinds == {"int"}:
        detected, sql_type = "int", _int_type(values)
    elif kinds <= {"int", "decimal"}:
        int_digits, scale = _decimal_shape(values)
        if scale > 8 or int_digits + scale > 38:
            detected, sql_type = "float", "FLOAT"
        else:
            precision = max(18, int_digits + scale) if int_digits + scale <= 18 else int_digits + scale
            detected, sql_type = "decimal", f"DECIMAL({precision},{scale})"
    elif kinds == {"bit"}:
        detected, sql_type = "bit", "BIT"
    elif kinds == {"date"}:
        detected, sql_type = "date", "DATE"
    elif kinds <= {"date", "datetime"}:
        detected, sql_type = "datetime", "DATETIME2"
    elif kinds == {"time"}:
        detected, sql_type = "time", "TIME"
    else:
        detected, sql_type = "text", text_type

    if column_types == "text":
        sql_type = text_type
    return ColumnProfile(sql_type, detected, max_length, nulls)


def profile_frame(df: pd.DataFrame, column_types: str = "infer", text_size: str = "max") -> dict[str, ColumnProfile]:
    return {col: profile_column(df[col], column_types, text_size) for col in df.columns}


# ── Conversion ───────────────────────────────────

def _parse_datetime(value: str) -> dt.datetime | None:
    text = value.replace("T", " ")
    if "." in text:  # Python 3.10 only accepts 3 or 6 fractional digits
        head, frac = text.rsplit(".", 1)
        text = f"{head}.{(frac + '000000')[:6]}"
    try:
        return dt.datetime.fromisoformat(text)
    except ValueError:
        return None


def _parse_time(value: str) -> dt.time | None:
    if "." in value:
        head, frac = value.rsplit(".", 1)
        value = f"{head}.{(frac + '000000')[:6]}"
    try:
        return dt.time.fromisoformat(value)
    except ValueError:
        return None


def _to_int(value):
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, numbers.Integral):
        return int(value)
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, Decimal) and value == value.to_integral_value():
        return int(value)
    if isinstance(value, str):
        text = value.replace(",", "") if re.fullmatch(r"[+-]?\d{1,3}(,\d{3})+", value) else value
        if _INT_TEXT.match(text):
            return int(text)
        if _DECIMAL_TEXT.match(text) and Decimal(text) == Decimal(text).to_integral_value():
            return int(Decimal(text))
    return value


def _to_decimal(value):
    if isinstance(value, bool):
        return Decimal(int(value))
    if isinstance(value, (numbers.Integral, float, Decimal)):
        return Decimal(to_text(value)) if isinstance(value, float) else Decimal(value)
    if isinstance(value, str) and _DECIMAL_TEXT.match(value):
        return Decimal(value)
    return value


def _to_float(value):
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (numbers.Real, Decimal)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return value
    return value


def _to_bit(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, numbers.Real) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        lower = value.strip().lower()
        if lower in _TRUE:
            return True
        if lower in _FALSE:
            return False
    return value


def _to_date(value):
    if isinstance(value, dt.datetime):
        return value.date()
    if isinstance(value, dt.date):
        return value
    if isinstance(value, str):
        parsed = _parse_datetime(value) if _DATETIME_TEXT.match(value) else None
        if parsed:
            return parsed.date()
        if _DATE_TEXT.match(value) and _parses(dt.date.fromisoformat, value):
            return dt.date.fromisoformat(value)
    return value


def _to_datetime(value):
    if isinstance(value, dt.datetime):
        return value
    if isinstance(value, dt.date):
        return dt.datetime.combine(value, dt.time(0))
    if isinstance(value, str):
        if _DATE_TEXT.match(value) and _parses(dt.date.fromisoformat, value):
            return dt.datetime.combine(dt.date.fromisoformat(value), dt.time(0))
        if _DATETIME_TEXT.match(value):
            return _parse_datetime(value) or value
    return value


def _to_time(value):
    if isinstance(value, dt.datetime):
        return value.time()
    if isinstance(value, dt.time):
        return value
    if isinstance(value, str) and _TIME_TEXT.match(value):
        return _parse_time(value) or value
    return value


_CONVERTERS = {
    "text": to_text,
    "int": _to_int,
    "decimal": _to_decimal,
    "float": _to_float,
    "bit": _to_bit,
    "date": _to_date,
    "datetime": _to_datetime,
    "time": _to_time,
}


def convert_value(value, sql_type: str):
    """Convert a value to suit ``sql_type``. Values that can't be converted are returned unchanged,
    so SQL Server rejects that row with its own error instead of DataForge guessing."""
    if value is None:
        return None
    converter = _CONVERTERS.get(type_family(sql_type))
    if converter is None:
        return value
    try:
        return converter(value)
    except (ValueError, ArithmeticError, TypeError):
        return value


def convert_frame(df: pd.DataFrame, types: dict[str, str]) -> pd.DataFrame:
    """Convert each column listed in ``types`` (column -> SQL type). Other columns are left as they are."""
    df = df.copy()
    for col, sql_type in types.items():
        if col in df.columns and type_family(sql_type) != "other":
            df[col] = pd.Series([convert_value(v, sql_type) for v in df[col].tolist()], index=df.index, dtype=object)
    return df
