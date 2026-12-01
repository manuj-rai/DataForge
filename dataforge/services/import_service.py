"""The import workflow: load file -> inspect table -> apply mapping -> (truncate) -> (create) -> insert.

UI-agnostic: callers observe progress through an ``ImportListener``.
"""

import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum

import pandas as pd

from ..config import CSV_DELIMITERS, ImportDefaults
from ..core.cleaning import prepare_dataframe
from ..core.column_matching import ColumnMatch, auto_match_columns, validate_mapping
from ..core.file_reader import ReadOptions, list_sheets, read_file
from ..core.types import ColumnProfile, convert_frame, normalize_sql_type, profile_frame
from ..db.sql_server import SqlServerClient, TableColumn, split_table_name

logger = logging.getLogger(__name__)

ColumnMapping = dict[str, str | None]  # file column -> SQL column (None = skip)
ClientFactory = Callable[[], SqlServerClient]
MAX_REPORTED_ROW_ERRORS = 5


class ImportMode(str, Enum):
    APPEND = "append"
    REPLACE = "replace"  # truncate the table first


class StatusKind(str, Enum):
    WORKING = "working"
    SUCCESS = "success"
    WARNING = "warning"
    ERROR = "error"


@dataclass(frozen=True)
class ImportOptions:
    """How files are read and how new tables are typed (from the import settings)."""
    encoding: str = "auto"
    delimiter: str | None = None
    null_values: tuple[str, ...] = ()
    column_types: str = "infer"   # infer | text
    text_size: str = "max"        # max | fit

    @classmethod
    def from_defaults(cls, imports: ImportDefaults) -> "ImportOptions":
        return cls(
            encoding=imports.csv_encoding,
            delimiter=CSV_DELIMITERS.get(imports.csv_delimiter),
            null_values=imports.null_values,
            column_types=imports.column_types,
            text_size=imports.text_size,
        )

    def read_options(self, sheet: str | None = None) -> ReadOptions:
        return ReadOptions(encoding=self.encoding, delimiter=self.delimiter, sheet=sheet)


@dataclass(frozen=True)
class ImportRequest:
    file_path: str
    table_name: str
    mode: ImportMode = ImportMode.APPEND
    mapping: ColumnMapping | None = None        # required when the table already exists
    column_types: dict[str, str] | None = None  # new table: file column -> SQL type (missing = detected)
    sheet: str | None = None                    # Excel sheet; None = the first


@dataclass(frozen=True)
class ImportResult:
    table_name: str
    rows_imported: int
    rows_failed: int = 0
    table_created: bool = False


@dataclass(frozen=True)
class FileSummary:
    total_rows: int
    columns: list[str]
    preview: pd.DataFrame
    profiles: dict[str, ColumnProfile] = field(default_factory=dict)
    sheets: list[str] = field(default_factory=list)
    sheet: str | None = None


@dataclass(frozen=True)
class TableAnalysis:
    table_name: str
    exists: bool
    columns: list[TableColumn] = field(default_factory=list)
    suggestions: dict[str, ColumnMatch] = field(default_factory=dict)


class ImportListener:
    """Receives progress from ImportService. Every hook defaults to a no-op.

    Hooks run on the thread executing the import.
    """

    def on_status(self, message: str, kind: StatusKind) -> None: ...

    def on_log(self, message: str, level: str) -> None: ...

    def on_progress(self, done: int, total: int) -> None: ...

    def on_stage(self, stage: str) -> None:
        """'read', 'connect', 'prepare' (map / create / truncate), then 'insert'."""

    def on_rejected(self, count: int) -> None:
        """Rows SQL Server has rejected so far."""


def qualify_table_name(name: str, default_schema: str = "dbo") -> str:
    """'Contacts' -> 'dbo.Contacts'; 'crm.Contacts' is left as is."""
    name = name.strip()
    schema, table = split_table_name(name) if "." in name else (default_schema, name)
    return f"{schema}.{table}"


class ImportService:
    def __init__(self, client_factory: ClientFactory, options: ImportOptions | None = None):
        self._client_factory = client_factory
        self.options = options or ImportOptions()

    # ── Read-only helpers ───────────────────────

    def server_info(self) -> dict:
        with self._client_factory() as db:
            return db.server_info()

    def list_tables(self) -> list[str]:
        with self._client_factory() as db:
            return db.get_all_tables()

    def load(self, file_path: str, sheet: str | None = None, preview_rows: int | None = None) -> pd.DataFrame:
        """Read and clean a file — exactly what an import would insert."""
        raw = read_file(file_path, preview_rows=preview_rows, options=self.options.read_options(sheet))
        return prepare_dataframe(raw, self.options.null_values)

    def summarize_file(self, file_path: str, preview_rows: int, sheet: str | None = None) -> FileSummary:
        """Row count, cleaned preview and a type profile of every column (reads the whole file once)."""
        sheets = list_sheets(file_path)
        if sheet is not None and sheet not in sheets:
            raise ValueError(f"The workbook has no sheet named '{sheet}'.")
        df = self.load(file_path, sheet)
        return FileSummary(
            total_rows=len(df),
            columns=list(df.columns),
            preview=df.head(preview_rows),
            profiles=profile_frame(df, self.options.column_types, self.options.text_size),
            sheets=sheets,
            sheet=sheet if sheet is not None else (sheets[0] if sheets else None),
        )

    def analyze(self, file_path: str, table_name: str, fuzzy_threshold: float, sheet: str | None = None) -> TableAnalysis:
        file_columns = list(self.load(file_path, sheet, preview_rows=1).columns)
        with self._client_factory() as db:
            if not db.table_exists(table_name):
                return TableAnalysis(table_name, exists=False)
            columns = db.get_existing_columns(table_name)
        targets = [c.name for c in columns if c.insertable]
        suggestions = auto_match_columns(file_columns, targets, threshold=fuzzy_threshold)
        return TableAnalysis(table_name, exists=True, columns=columns, suggestions=suggestions)

    # ── The import ──────────────────────────────

    def run(self, request: ImportRequest, listener: ImportListener | None = None) -> ImportResult:
        """Run the import. Raises on failure; nothing is written if validation fails."""
        listener = listener or ImportListener()
        table = request.table_name
        rejected: list[tuple[int, str]] = []

        def status(message: str, kind: StatusKind = StatusKind.WORKING) -> None:
            listener.on_status(message, kind)

        def log(message: str, level: str = "INFO") -> None:
            logger.log(logging.WARNING if level == "WARN" else logging.getLevelName(level), message)
            listener.on_log(message, level)

        def progress(done: int, total: int) -> None:
            listener.on_progress(done, total)
            status(f"Inserting rows… {done:,} of {total:,}")

        def row_error(index: int, message: str) -> None:
            rejected.append((index, message))
            listener.on_rejected(len(rejected))
            if len(rejected) <= MAX_REPORTED_ROW_ERRORS:
                # +2: spreadsheet rows count from 1 and the first row holds the headers.
                log(f"Row {index + 2} rejected: {message}", "WARN")

        listener.on_stage("read")
        status("Reading file…")
        df = self.load(request.file_path, request.sheet)
        total = len(df)
        listener.on_progress(0, total)
        log(f"Loaded {total:,} rows × {len(df.columns)} columns" + (f" from sheet '{request.sheet}'." if request.sheet else "."))

        listener.on_stage("connect")
        status("Connecting to SQL Server…")
        with self._client_factory() as db:
            log("Connected to SQL Server.")
            listener.on_stage("prepare")
            status("Checking the table…")
            exists = db.table_exists(table)

            if exists:
                columns = db.get_existing_columns(table)
                log(f"Table '{table}' exists with {len(columns)} columns.")
                if request.mapping is None:
                    raise ValueError(f"Table '{table}' already exists — a column mapping is required.")
                insertable = [c for c in columns if c.insertable]
                df = self.apply_mapping(df, request.mapping, [c.name for c in insertable])
                if df.columns.empty:
                    raise ValueError("No columns are mapped — map at least one column.")
                missing = [c.name for c in insertable if c.required and c.name not in df.columns]
                if missing:
                    raise ValueError(f"Required column{'s' if len(missing) > 1 else ''} not filled: {', '.join(missing)}. "
                                     "SQL Server would reject every row — map a file column to each.")
                log(f"Mapped {len(df.columns)} columns: {', '.join(df.columns)}")
                types = {c.name: c.type for c in columns if c.name in df.columns}
                df = convert_frame(df, types)
            else:
                if request.mapping is not None:
                    df = self.select_columns(df, request.mapping)
                types = self.new_column_types(df, request.column_types)
                status("Creating table…")
                db.create_table(table, df, types)
                log(f"Table '{table}' created: " + ", ".join(f"{c} {t}" for c, t in types.items()))
                df = convert_frame(df, types)

            # Replace: truncate and insert commit together, so a failed insert rolls back
            # to the original rows instead of leaving an empty table.
            replacing = exists and request.mode == ImportMode.REPLACE
            if replacing:
                status("Truncating table…")
                db.truncate_table(table, commit=False)
                log(f"Table '{table}' will be truncated (replace mode) — committed together with the insert.", "WARN")

            listener.on_stage("insert")
            status("Inserting rows…")
            failed = db.insert_data(table, df, progress_callback=progress, row_fallback=not replacing,
                                    error_callback=row_error)

        imported = total - failed
        listener.on_progress(total, total)
        if failed:
            more = failed - min(failed, MAX_REPORTED_ROW_ERRORS)
            if more:
                log(f"…and {more:,} more rejected rows. Details are in the server log.", "WARN")
            kind = StatusKind.ERROR if not imported else StatusKind.WARNING
            status(f"Imported {imported:,} rows into '{table}' — {failed:,} rejected", kind)
        else:
            status(f"Imported {imported:,} rows into '{table}'", StatusKind.SUCCESS)
        log(f"Done — {imported:,} rows imported into '{table}'.")
        return ImportResult(table_name=table, rows_imported=imported, rows_failed=failed, table_created=not exists)

    def new_column_types(self, df: pd.DataFrame, requested: dict[str, str] | None) -> dict[str, str]:
        """SQL type for each column of a new table: the requested type, else the detected one."""
        requested = requested or {}
        profiles = None
        types: dict[str, str] = {}
        for col in df.columns:
            if requested.get(col):
                types[col] = normalize_sql_type(requested[col])
                continue
            if profiles is None:
                profiles = profile_frame(df, self.options.column_types, self.options.text_size)
            types[col] = profiles[col].sql_type
        return types

    @staticmethod
    def apply_mapping(df: pd.DataFrame, mapping: ColumnMapping, sql_columns: list[str]) -> pd.DataFrame:
        """Rename mapped columns and drop skipped ones. Columns missing from the mapping are dropped."""
        mapping = {col: mapping.get(col) for col in df.columns}
        validate_mapping(mapping, sql_columns)
        df = df.rename(columns={k: v for k, v in mapping.items() if v})
        return df.drop(columns=[k for k, v in mapping.items() if not v], errors="ignore")

    @staticmethod
    def select_columns(df: pd.DataFrame, mapping: ColumnMapping) -> pd.DataFrame:
        """For a new table: keep the file columns whose mapping is set, drop the rest."""
        keep = [col for col in df.columns if mapping.get(col)]
        if not keep:
            raise ValueError("No columns are selected — include at least one column.")
        return df[keep]
