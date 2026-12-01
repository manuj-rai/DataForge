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


def prepare_dataframe(df: pd.DataFrame) -> pd.DataFrame:
    """Sanitise column names and clean values — the standard pipeline for imported files."""
    df.columns = [sanitize_column_name(c) for c in df.columns]
    return clean_dataframe(df)
