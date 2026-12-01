"""Read CSV / Excel files into DataFrames."""

import os

import pandas as pd

SUPPORTED_EXTENSIONS = (".csv", ".xlsx", ".xls")
_EXCEL_ENGINES = {".xlsx": "openpyxl", ".xls": "xlrd"}


def file_extension(file_path: str) -> str:
    return os.path.splitext(str(file_path))[1].lower()


def is_supported(file_path: str) -> bool:
    return file_extension(file_path) in SUPPORTED_EXTENSIONS


def read_file(file_path, preview_rows: int | None = None) -> pd.DataFrame:
    ext = file_extension(file_path)
    read_args = {"nrows": preview_rows} if preview_rows else {}
    if ext == ".csv":
        return pd.read_csv(file_path, **read_args)
    if ext in _EXCEL_ENGINES:
        return pd.read_excel(file_path, engine=_EXCEL_ENGINES[ext], **read_args)
    raise ValueError("Unsupported file format. Use .csv, .xlsx, or .xls")


def count_rows(file_path) -> int | None:
    """Return the row count (excluding header) by reading only the first column."""
    ext = file_extension(file_path)
    try:
        if ext == ".csv":
            df = pd.read_csv(file_path, usecols=[0])
        else:
            df = pd.read_excel(file_path, usecols=[0], engine=_EXCEL_ENGINES.get(ext))
        return len(df)
    except Exception:
        return None
