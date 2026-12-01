"""Build ODBC connection strings for SQL Server."""

from ..config import DatabaseConfig


def _odbc_value(value: str) -> str:
    """Brace-quote values containing ODBC special characters (e.g. ';' in a password)."""
    value = str(value)
    if any(ch in value for ch in ";{}=") or value != value.strip():
        return "{" + value.replace("}", "}}") + "}"
    return value


def build_connection_string(db: DatabaseConfig) -> str:
    if db.connection_string_override:
        return db.connection_string_override

    parts = {
        "DRIVER": "{" + db.driver.strip("{}") + "}",
        "SERVER": _odbc_value(db.server),
        "DATABASE": _odbc_value(db.name),
    }
    if db.auth == "windows":
        parts["Trusted_Connection"] = "yes"
    else:
        parts["UID"] = _odbc_value(db.user)
        parts["PWD"] = _odbc_value(db.password)
    parts["Encrypt"] = "yes" if db.encrypt else "no"
    if db.trust_server_certificate:
        parts["TrustServerCertificate"] = "yes"
    return ";".join(f"{k}={v}" for k, v in parts.items())
