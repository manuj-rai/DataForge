"""Normalise column names and cell values before they reach SQL Server."""

import re

import pandas as pd

_PHONE_PREFIX = re.compile(r"(?i)^ph:\s*")


def sanitize_column_name(col) -> str:
    return re.sub(r"[^a-zA-Z0-9_]", "", str(col).strip().replace(" ", "_").lower())


def is_phone_column(col: str) -> bool:
    name = col.lower()
    return "tel" in name or "phone" in name


def _nulls_to_none(df: pd.DataFrame) -> pd.DataFrame:
    return df.astype(object).where(pd.notnull(df), None)


def clean_dataframe(df: pd.DataFrame) -> pd.DataFrame:
    df = _nulls_to_none(df)
    for col in df.columns:
        df[col] = df[col].apply(lambda x: x.to_pydatetime() if isinstance(x, pd.Timestamp) else x)

    for col in (c for c in df.columns if is_phone_column(c)):
        df[col] = df[col].apply(lambda x: _PHONE_PREFIX.sub("", x).strip() if isinstance(x, str) else x)

    for col in df.columns:
        df[col] = df[col].apply(lambda x: x.strip() if isinstance(x, str) else x)

    # pandas 3 re-infers a string dtype after .apply(), turning None back into NaN.
    return _nulls_to_none(df)


def unique_column_names(names) -> list[str]:
    """Sanitise names and make them unique and non-empty: '#' -> 'column_1', a second 'email' -> 'email_2'."""
    result: list[str] = []
    seen: set[str] = set()
    for position, raw in enumerate(names, start=1):
        base = sanitize_column_name(raw) or f"column_{position}"
        name, n = base, 2
        while name in seen:
            name, n = f"{base}_{n}", n + 1
        seen.add(name)
        result.append(name)
    return result


def prepare_dataframe(df: pd.DataFrame) -> pd.DataFrame:
    """Sanitise column names and clean values — the standard pipeline for imported files."""
    df.columns = unique_column_names(df.columns)
    return clean_dataframe(df)
