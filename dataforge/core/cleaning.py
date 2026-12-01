"""Normalise column names and cell values before they reach SQL Server."""

import re
import unicodedata

import pandas as pd

_PHONE_PREFIX = re.compile(r"(?i)^ph:\s*")
_PHONE_NAME = re.compile(r"phone|(?:^|_)(?:tel|mobile|mob|cell|fax)(?:_|$)")
_SAFE_FLOAT_INT = 2**53


def sanitize_column_name(col) -> str:
    """'First Name' -> 'first_name', 'Città' -> 'citta' (accents are dropped, not the letters)."""
    ascii_text = unicodedata.normalize("NFKD", str(col)).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-zA-Z0-9_]", "", ascii_text.strip().replace(" ", "_").lower())


def is_phone_column(col: str) -> bool:
    """'phone', 'telephone', 'tel_no', 'mobile' — but not 'hotel_name' or 'intel_code'."""
    return bool(_PHONE_NAME.search(col.lower()))


def _nulls_to_none(df: pd.DataFrame) -> pd.DataFrame:
    return df.astype(object).where(pd.notnull(df), None)


def _whole_floats_to_int(df: pd.DataFrame) -> pd.DataFrame:
    """A numeric column with blanks is read as floats (1001 -> 1001.0); turn whole numbers back into ints."""
    for col in df.columns:
        series = df[col]
        if pd.api.types.is_float_dtype(series):
            values = series.dropna()
            if len(values) and (values.abs() < _SAFE_FLOAT_INT).all() and (values % 1 == 0).all():
                df[col] = series.astype("Int64")
    return df


def clean_dataframe(df: pd.DataFrame, null_values=()) -> pd.DataFrame:
    """Trim text, strip 'Ph:' from phone columns, and turn blanks (and any ``null_values``) into None."""
    nulls = {v.lower() for v in null_values}
    df = _nulls_to_none(_whole_floats_to_int(df.copy()))

    for col in df.columns:
        phone = is_phone_column(col)

        def clean(x, phone=phone):
            if isinstance(x, pd.Timestamp):
                return x.to_pydatetime()
            if isinstance(x, str):
                if phone:
                    x = _PHONE_PREFIX.sub("", x)
                x = x.strip()
                if not x or x.lower() in nulls:
                    return None
            return x

        df[col] = pd.Series([clean(x) for x in df[col].tolist()], index=df.index, dtype=object)

    # pandas may re-infer a dtype that turns None back into NaN.
    return _nulls_to_none(df)


def unique_column_names(names) -> list[str]:
    """Sanitise names and make them unique and non-empty: '#' -> 'column_1', a second 'email' -> 'email_2'."""
    result: list[str] = []
    seen: set[str] = set()
    for position, raw in enumerate(names, start=1):
        base = sanitize_column_name(raw)[:120] or f"column_{position}"
        name, n = base, 2
        while name in seen:
            name, n = f"{base}_{n}", n + 1
        seen.add(name)
        result.append(name)
    return result


def prepare_dataframe(df: pd.DataFrame, null_values=()) -> pd.DataFrame:
    """Sanitise column names and clean values — the standard pipeline for imported files."""
    df.columns = unique_column_names(df.columns)
    return clean_dataframe(df, null_values)
