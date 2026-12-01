"""SQL Server client used by the import workflow."""

import logging
import re
from collections.abc import Callable

import numpy as np
import pandas as pd
import pyodbc

logger = logging.getLogger(__name__)

ProgressCallback = Callable[[int, int], None]

_NEW_TABLE_NAME = re.compile(r"^[a-zA-Z0-9_.]+$")
_SIZED_TYPES = {"varchar", "nvarchar", "char", "nchar", "binary", "varbinary"}
_PRECISION_TYPES = {"decimal", "numeric"}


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


def _format_sql_type(data_type: str, max_length: int, precision: int, scale: int) -> str:
    if data_type in _SIZED_TYPES:
        return f"{data_type}(MAX)" if max_length == -1 else f"{data_type}({max_length})"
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

    def get_existing_columns(self, table_name: str) -> list[tuple[str, str]]:
        """Return [(column_name, display_type)] in table order, e.g. ('email', 'nvarchar(255)')."""
        self.cursor.execute(
            """
            SELECT c.name AS column_name, t.name AS data_type, c.max_length, c.precision, c.scale
            FROM sys.columns c
            JOIN sys.types t ON c.user_type_id = t.user_type_id
            WHERE c.object_id = OBJECT_ID(?)
            ORDER BY c.column_id
            """,
            qualified_table_name(table_name),
        )
        return [
            (row.column_name, _format_sql_type(row.data_type, row.max_length, row.precision, row.scale))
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

    def create_table(self, table_name: str, df: pd.DataFrame) -> None:
        if not _NEW_TABLE_NAME.match(table_name):
            raise ValueError("Invalid table name. Use letters, digits, underscores and an optional 'schema.' prefix.")
        column_defs = ",\n    ".join(f"{quote_identifier(col)} NVARCHAR(MAX)" for col in df.columns)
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
    ) -> int:
        """Insert all rows in one batch. Returns the number of rows that failed.

        If the batch fails: with ``row_fallback`` the rows are retried one by one (bad rows are skipped);
        without it the transaction is rolled back and the error is raised.
        """
        columns = ", ".join(quote_identifier(col) for col in df.columns)
        placeholders = ", ".join("?" for _ in df.columns)
        insert_sql = f"INSERT INTO {qualified_table_name(table_name)} ({columns}) VALUES ({placeholders})"

        rows = [[to_db_value(v) for v in row] for row in df.itertuples(index=False, name=None)]
        total = len(rows)

        try:
            self.cursor.fast_executemany = True
            self.cursor.executemany(insert_sql, rows)
            self.conn.commit()
            if progress_callback:
                progress_callback(total, total)
            return 0
        except Exception as e:
            self.conn.rollback()
            if not row_fallback:
                logger.error("Batch insert failed, rolled back: %s", e)
                raise
            logger.error("Batch insert failed: %s. Trying row-by-row...", e)

        errors = 0
        for i, row in enumerate(rows):
            try:
                self.cursor.execute(insert_sql, row)
                self.conn.commit()
            except Exception as row_error:
                self.conn.rollback()
                errors += 1
                logger.error("Row %d failed: %s", i, row_error)
            if progress_callback and (i % 50 == 0 or i == total - 1):
                progress_callback(i + 1, total)
        if errors:
            logger.warning("%d rows failed during row-by-row fallback.", errors)
        return errors
