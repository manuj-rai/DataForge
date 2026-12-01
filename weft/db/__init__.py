"""Database access."""

from ..config import DatabaseConfig
from .connection import build_connection_string
from .sql_server import SqlServerClient, qualified_table_name, quote_identifier, split_table_name


def create_client(db: DatabaseConfig) -> SqlServerClient:
    return SqlServerClient(build_connection_string(db), timeout=db.timeout)


__all__ = [
    "SqlServerClient",
    "build_connection_string",
    "create_client",
    "qualified_table_name",
    "quote_identifier",
    "split_table_name",
]
