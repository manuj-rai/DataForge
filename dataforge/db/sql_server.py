"""SQL Server client used by the import workflow."""

import logging
import re
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np
import pandas as pd
import pyodbc

from ..core.types import normalize_sql_type

logger = logging.getLogger(__name__)

ProgressCallback = Callable[[int, int], None]
RowErrorCallback = Callable[[int, str], None]  # (0-based data row, message)

INSERT_CHUNK_ROWS = 5000      # largest batch per round trip
PROGRESS_STEPS = 40           # aim for about this many progress updates per import
ROW_RETRY_PROGRESS_EVERY = 100

_NEW_TABLE_NAME = re.compile(r"^(?:[A-Za-z0-9_]+\.)?[A-Za-z0-9_]+$")
_SIZED_TYPES = {"varchar", "nvarchar", "char", "nchar", "binary", "varbinary"}
_DOUBLE_BYTE_TYPES = {"nvarchar", "nchar"}  # sys.columns.max_length is in bytes: nvarchar(255) -> 510
_PRECISION_TYPES = {"decimal", "numeric"}
_GENERATED_TYPES = {"timestamp", "rowversion"}


@dataclass(frozen=True)
class TableColumn:
    name: str
    type: str
    nullable: bool = True
    identity: bool = False
    computed: bool = False
    has_default: bool = False

    @property
    def insertable(self) -> bool:
        """SQL Server fills identity, computed and rowversion columns itself."""
        return not (self.identity or self.computed or self.type.lower() in _GENERATED_TYPES)

    @property
    def required(self) -> bool:
        """Every inserted row must give this column a value."""
        return self.insertable and not self.nullable and not self.has_default


def split_table_name(full_name: str) -> tuple[str, str]:
    """'schema.table' -> ('schema', 'table'); a bare name defaults to the dbo schema."""
    if "." in full_name:
        schema, table = full_name.split(".", 1)
        return schema, table
    return "dbo", full_name


def quote_identifier(name: str) -> str:
    """Bracket-quote a SQL Server identifier, escaping any closing brackets."""
    return "[" + str(name).replace("]", "]]") + "]"


def qualified_table_name(full_name: str) -> str:
    schema, table = split_table_name(full_name)
    return f"{quote_identifier(schema)}.{quote_identifier(table)}"


def to_db_value(val):
    """Convert pandas/numpy values to plain Python types pyodbc can bind."""
    if val is None or val is pd.NaT:
        return None
    if isinstance(val, pd.Timestamp):
        return val.to_pydatetime()
    if isinstance(val, float) and val != val:  # NaN
        return None
    if isinstance(val, np.integer):
        return int(val)
    if isinstance(val, np.floating):
        return None if val != val else float(val)
    if isinstance(val, np.bool_):
        return bool(val)
    return val


def short_error(error: Exception) -> str:
    """'[22018] [Microsoft][ODBC Driver 17 for SQL Server][SQL Server]Conversion failed … (245) (SQLExecDirectW)'
    -> 'Conversion failed …'"""
    message = str(error.args[1]) if len(getattr(error, "args", ())) > 1 else str(error)
    message = re.sub(r"^(?:\s*\[[^\]]*\])+\s*", "", message)
    message = re.sub(r"\s*\(\d+\)\s*(?:\(SQL\w+\))?\s*$", "", message)
    return message.strip() or str(error)


def _format_sql_type(data_type: str, max_length: int, precision: int, scale: int) -> str:
    if data_type in _SIZED_TYPES:
        if max_length == -1:
            return f"{data_type}(MAX)"
        length = max_length // 2 if data_type in _DOUBLE_BYTE_TYPES else max_length
        return f"{data_type}({length})"
    if data_type in _PRECISION_TYPES:
        return f"{data_type}({precision},{scale})"
    return data_type


class SqlServerClient:
    """Thin wrapper around a pyodbc connection. Use as a context manager."""

    def __init__(self, conn_str: str, timeout: int = 15):
        self.conn_str = conn_str
        self.timeout = timeout
        self.conn = None
        self.cursor = None

    def __enter__(self):
        self.connect()
        return self

    def __exit__(self, *exc):
        self.close()

    def connect(self) -> None:
        self.conn = pyodbc.connect(self.conn_str, timeout=self.timeout)
        self.cursor = self.conn.cursor()

    def close(self) -> None:
        if self.cursor:
            self.cursor.close()
            self.cursor = None
        if self.conn:
            self.conn.close()
            self.conn = None

    # ── Schema ──────────────────────────────────

    def server_info(self) -> dict:
        self.cursor.execute(
            "SELECT @@SERVERNAME, DB_NAME(), SUSER_SNAME(), CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), "
            "CAST(SERVERPROPERTY('Edition') AS nvarchar(128))"
        )
        server, database, login, version, edition = self.cursor.fetchone()
        return {"server": server, "database": database, "login": login, "version": version, "edition": edition}

    def table_exists(self, table_name: str) -> bool:
        schema, table = split_table_name(table_name)
        self.cursor.execute(
            "SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
            schema, table,
        )
        return self.cursor.fetchone() is not None

    def get_existing_columns(self, table_name: str) -> list[TableColumn]:
        """Columns in table order, e.g. TableColumn('email', 'nvarchar(255)', nullable=True)."""
        self.cursor.execute(
            """
            SELECT c.name AS column_name, t.name AS data_type, c.max_length, c.precision, c.scale,
                   c.is_nullable, c.is_identity, c.is_computed,
                   CAST(CASE WHEN c.default_object_id <> 0 THEN 1 ELSE 0 END AS bit) AS has_default
            FROM sys.columns c
            JOIN sys.types t ON c.user_type_id = t.user_type_id
            WHERE c.object_id = OBJECT_ID(?)
            ORDER BY c.column_id
            """,
            qualified_table_name(table_name),
        )
        return [
            TableColumn(
                name=row.column_name,
                type=_format_sql_type(row.data_type, row.max_length, row.precision, row.scale),
                nullable=bool(row.is_nullable),
                identity=bool(row.is_identity),
                computed=bool(row.is_computed),
                has_default=bool(row.has_default),
            )
            for row in self.cursor.fetchall()
        ]

    def get_all_tables(self) -> list[str]:
        self.cursor.execute(
            """
            SELECT TABLE_SCHEMA + '.' + TABLE_NAME
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_TYPE = 'BASE TABLE'
            ORDER BY TABLE_SCHEMA, TABLE_NAME
            """
        )
        return [row[0] for row in self.cursor.fetchall()]

    # ── DDL ─────────────────────────────────────

    def create_table(self, table_name: str, df: pd.DataFrame, column_types: dict[str, str] | None = None) -> None:
        """Create a table with one column per DataFrame column. Types default to NVARCHAR(MAX)."""
        if not _NEW_TABLE_NAME.match(table_name):
            raise ValueError("Invalid table name. Use letters, digits, underscores and an optional 'schema.' prefix.")
        column_types = column_types or {}
        column_defs = ",\n    ".join(
            f"{quote_identifier(col)} {normalize_sql_type(column_types.get(col, 'NVARCHAR(MAX)'))} NULL"
            for col in df.columns
        )
        create_sql = f"CREATE TABLE {qualified_table_name(table_name)} (\n    {column_defs}\n);"
        logger.info("Creating table:\n%s", create_sql)
        self.cursor.execute(create_sql)
        self.conn.commit()

    def truncate_table(self, table_name: str, commit: bool = True) -> None:
        """TRUNCATE is transactional in SQL Server: with commit=False it is undone by a later rollback."""
        self.cursor.execute(f"TRUNCATE TABLE {qualified_table_name(table_name)}")
        if commit:
            self.conn.commit()

    # ── DML ─────────────────────────────────────

    def insert_data(
        self,
        table_name: str,
        df: pd.DataFrame,
        progress_callback: ProgressCallback | None = None,
        row_fallback: bool = True,
        error_callback: RowErrorCallback | None = None,
        chunk_rows: int | None = None,
    ) -> int:
        """Insert rows in chunks of ``chunk_rows`` (default: sized for ~40 progress updates, 500–5,000 rows).
        Returns the number of rows that failed.

        With ``row_fallback`` (append) each chunk commits on its own; a chunk that fails is retried row
        by row and rows SQL Server rejects are skipped. Without it (replace) everything — including an
        earlier uncommitted TRUNCATE — commits once at the end, and any error rolls it all back.
        """
        columns = ", ".join(quote_identifier(col) for col in df.columns)
        placeholders = ", ".join("?" for _ in df.columns)
        insert_sql = f"INSERT INTO {qualified_table_name(table_name)} ({columns}) VALUES ({placeholders})"

        rows = [[to_db_value(v) for v in row] for row in df.itertuples(index=False, name=None)]
        total = len(rows)
        failed = 0
        chunk_rows = chunk_rows or max(500, min(INSERT_CHUNK_ROWS, -(-total // PROGRESS_STEPS)))
        report = (lambda done: progress_callback(done, total)) if progress_callback else None

        for start in range(0, total, chunk_rows):
            chunk = rows[start:start + chunk_rows]
            try:
                self.cursor.fast_executemany = True
                self.cursor.executemany(insert_sql, chunk)
                if row_fallback:
                    self.conn.commit()
            except Exception as e:
                self.conn.rollback()
                if not row_fallback:
                    logger.error("Insert failed, rolled back: %s", e)
                    raise
                logger.warning("Batch of rows %d–%d failed (%s). Retrying row by row…",
                               start + 1, start + len(chunk), short_error(e))
                failed += self._insert_one_by_one(insert_sql, chunk, start, error_callback, report)
            if progress_callback:
                progress_callback(start + len(chunk), total)

        if not row_fallback:
            self.conn.commit()
        if failed:
            logger.warning("%d of %d rows were rejected.", failed, total)
        return failed

    def _insert_one_by_one(self, insert_sql: str, rows: list, offset: int, error_callback, report=None) -> int:
        """Retry a failed batch one row at a time (slow), reporting progress as it goes."""
        failed = 0
        for i, row in enumerate(rows, start=offset):
            if report and i > offset and (i - offset) % ROW_RETRY_PROGRESS_EVERY == 0:
                report(i)
            try:
                self.cursor.execute(insert_sql, row)
                self.conn.commit()
            except Exception as row_error:
                self.conn.rollback()
                failed += 1
                logger.error("Row %d failed: %s", i + 1, row_error)
                if error_callback:
                    error_callback(i, short_error(row_error))
        return failed
