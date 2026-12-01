"""The import workflow: load file -> inspect table -> apply mapping -> (truncate) -> (create) -> insert.

UI-agnostic: callers observe progress through an ``ImportListener``.
"""

import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum

import pandas as pd

from ..core.cleaning import prepare_dataframe
from ..core.column_matching import ColumnMatch, auto_match_columns, validate_mapping
from ..core.file_reader import count_rows, read_file
from ..db.sql_server import SqlServerClient, split_table_name

logger = logging.getLogger(__name__)

ColumnMapping = dict[str, str | None]  # file column -> SQL column (None = skip)
ClientFactory = Callable[[], SqlServerClient]


class ImportMode(str, Enum):
    APPEND = "append"
    REPLACE = "replace"  # truncate the table first


class StatusKind(str, Enum):
    WORKING = "working"
    SUCCESS = "success"
    WARNING = "warning"
    ERROR = "error"


@dataclass(frozen=True)
class ImportRequest:
    file_path: str
    table_name: str
    mode: ImportMode = ImportMode.APPEND
    mapping: ColumnMapping | None = None  # required when the table already exists


@dataclass(frozen=True)
class ImportResult:
    table_name: str
    rows_imported: int
    rows_failed: int = 0
    table_created: bool = False


@dataclass(frozen=True)
class FileSummary:
    total_rows: int | None
    columns: list[str]
    preview: pd.DataFrame


@dataclass(frozen=True)
class TableAnalysis:
    table_name: str
    exists: bool
    columns: list[tuple[str, str]] = field(default_factory=list)
    suggestions: dict[str, ColumnMatch] = field(default_factory=dict)


class ImportListener:
    """Receives progress from ImportService. Every hook defaults to a no-op.

    Hooks run on the thread executing the import.
    """

    def on_status(self, message: str, kind: StatusKind) -> None: ...

    def on_log(self, message: str, level: str) -> None: ...

    def on_progress(self, done: int, total: int) -> None: ...


def qualify_table_name(name: str, default_schema: str = "dbo") -> str:
    """'Contacts' -> 'dbo.Contacts'; 'crm.Contacts' is left as is."""
    name = name.strip()
    schema, table = split_table_name(name) if "." in name else (default_schema, name)
    return f"{schema}.{table}"


class ImportService:
    def __init__(self, client_factory: ClientFactory):
        self._client_factory = client_factory

    # ── Read-only helpers ───────────────────────

    def server_info(self) -> dict:
        with self._client_factory() as db:
            return db.server_info()

    def list_tables(self) -> list[str]:
        with self._client_factory() as db:
            return db.get_all_tables()

    @staticmethod
    def summarize_file(file_path: str, preview_rows: int) -> FileSummary:
        preview = prepare_dataframe(read_file(file_path, preview_rows=preview_rows))
        return FileSummary(total_rows=count_rows(file_path), columns=list(preview.columns), preview=preview)

    def analyze(self, file_path: str, table_name: str, fuzzy_threshold: float) -> TableAnalysis:
        file_columns = list(prepare_dataframe(read_file(file_path, preview_rows=1)).columns)
        with self._client_factory() as db:
            if not db.table_exists(table_name):
                return TableAnalysis(table_name, exists=False)
            columns = db.get_existing_columns(table_name)
        suggestions = auto_match_columns(file_columns, [name for name, _ in columns], threshold=fuzzy_threshold)
        return TableAnalysis(table_name, exists=True, columns=columns, suggestions=suggestions)

    # ── The import ──────────────────────────────

    def run(self, request: ImportRequest, listener: ImportListener | None = None) -> ImportResult:
        """Run the import. Raises on failure; nothing is written if validation fails."""
        listener = listener or ImportListener()
        table = request.table_name

        def status(message: str, kind: StatusKind = StatusKind.WORKING) -> None:
            listener.on_status(message, kind)

        def log(message: str, level: str = "INFO") -> None:
            logger.log(logging.WARNING if level == "WARN" else logging.getLevelName(level), message)
            listener.on_log(message, level)

        def progress(done: int, total: int) -> None:
            listener.on_progress(done, total)
            status(f"Inserting rows… {done:,} of {total:,}")

        status("Reading file…")
        df = prepare_dataframe(read_file(request.file_path))
        total = len(df)
        listener.on_progress(0, total)
        log(f"Loaded {total:,} rows × {len(df.columns)} columns.")

        status("Connecting to SQL Server…")
        with self._client_factory() as db:
            log("Connected to SQL Server.")
            exists = db.table_exists(table)

            if exists:
                columns = db.get_existing_columns(table)
                log(f"Table '{table}' exists with {len(columns)} columns.")
                if request.mapping is None:
                    raise ValueError(f"Table '{table}' already exists — a column mapping is required.")
                df = self.apply_mapping(df, request.mapping, [name for name, _ in columns])
                if df.columns.empty:
                    raise ValueError("No columns are mapped — map at least one column.")
                log(f"Mapped {len(df.columns)} columns: {', '.join(df.columns)}")
            else:
                if request.mapping is not None:
                    df = self.select_columns(df, request.mapping)
                status("Creating table…")
                db.create_table(table, df)
                log(f"Table '{table}' created with {len(df.columns)} NVARCHAR(MAX) columns.")

            # Replace: truncate and insert commit together, so a failed insert rolls back
            # to the original rows instead of leaving an empty table.
            replacing = exists and request.mode == ImportMode.REPLACE
            if replacing:
                status("Truncating table…")
                db.truncate_table(table, commit=False)
                log(f"Table '{table}' will be truncated (replace mode) — committed together with the insert.", "WARN")

            status("Inserting rows…")
            failed = db.insert_data(table, df, progress_callback=progress, row_fallback=not replacing)

        imported = total - failed
        listener.on_progress(total, total)
        if failed:
            status(f"Imported {imported:,} rows into '{table}' — {failed:,} failed", StatusKind.WARNING)
            log(f"{failed:,} rows were rejected by SQL Server and skipped. Details are in the server log.", "WARN")
        else:
            status(f"Imported {imported:,} rows into '{table}'", StatusKind.SUCCESS)
        log(f"Done — {imported:,} rows imported into '{table}'.")
        return ImportResult(table_name=table, rows_imported=imported, rows_failed=failed, table_created=not exists)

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
