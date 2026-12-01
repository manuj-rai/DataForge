"""Read CSV / Excel files into DataFrames.

CSV cells are read as text, exactly as written: '01234' keeps its leading zero, 'NA' stays 'NA',
and only empty cells become NULL. Excel cells keep the type Excel stored (number, date, text…).
"""

import codecs
import os
from dataclasses import dataclass

import pandas as pd

SUPPORTED_EXTENSIONS = (".csv", ".xlsx", ".xls")
_EXCEL_ENGINES = {".xlsx": "openpyxl", ".xls": "xlrd"}
_AUTO_ENCODINGS = ("utf-8-sig", "cp1252", "latin-1")  # latin-1 decodes any byte, so it always succeeds
_DELIMITERS = (",", ";", "\t", "|")


@dataclass(frozen=True)
class ReadOptions:
    encoding: str = "auto"         # CSV: 'auto' or a codec name
    delimiter: str | None = None   # CSV: None = detect from the header line
    sheet: str | None = None       # Excel: sheet name; None = the first sheet


def file_extension(file_path: str) -> str:
    return os.path.splitext(str(file_path))[1].lower()


def is_supported(file_path: str) -> bool:
    return file_extension(file_path) in SUPPORTED_EXTENSIONS


def is_excel(file_path) -> bool:
    return file_extension(file_path) in _EXCEL_ENGINES


def list_sheets(file_path) -> list[str]:
    """Sheet names of an Excel workbook, in order; [] for CSV."""
    ext = file_extension(file_path)
    if ext not in _EXCEL_ENGINES:
        return []
    with pd.ExcelFile(file_path, engine=_EXCEL_ENGINES[ext]) as book:
        return [str(name) for name in book.sheet_names]


def read_file(file_path, preview_rows: int | None = None, options: ReadOptions | None = None) -> pd.DataFrame:
    options = options or ReadOptions()
    ext = file_extension(file_path)
    read_args = {"nrows": preview_rows} if preview_rows else {}
    if ext == ".csv":
        return _read_csv(file_path, options, read_args)
    if ext in _EXCEL_ENGINES:
        sheet = options.sheet if options.sheet is not None else 0
        return pd.read_excel(file_path, engine=_EXCEL_ENGINES[ext], sheet_name=sheet, **read_args)
    raise ValueError("Unsupported file format. Use .csv, .xlsx, or .xls")


def detect_delimiter(header_line: str) -> str:
    """The candidate delimiter that appears most often in the header line (comma when none does)."""
    counts = {d: header_line.count(d) for d in _DELIMITERS}
    best = max(counts, key=counts.get)
    return best if counts[best] else ","


def _encodings_to_try(file_path, encoding: str) -> tuple[str, ...]:
    if encoding != "auto":
        return (encoding,)
    with open(file_path, "rb") as f:
        head = f.read(4)
    if head.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return ("utf-16",)
    return _AUTO_ENCODINGS


def _first_line(file_path, encoding: str) -> str:
    with open(file_path, encoding=encoding, errors="replace", newline="") as f:
        for line in f:
            if line.strip():
                return line
    return ""


def _read_csv(file_path, options: ReadOptions, read_args: dict) -> pd.DataFrame:
    encodings = _encodings_to_try(file_path, options.encoding)
    for attempt, encoding in enumerate(encodings, start=1):
        delimiter = options.delimiter or detect_delimiter(_first_line(file_path, encoding))
        try:
            return pd.read_csv(
                file_path, sep=delimiter, encoding=encoding, dtype=str,
                keep_default_na=False, na_values=[""], **read_args,
            )
        except UnicodeDecodeError:
            if attempt == len(encodings):
                raise
    raise AssertionError("unreachable")
