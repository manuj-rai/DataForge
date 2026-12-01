"""Every setting the Settings page shows: how to label, explain and edit it.

The keys are the environment variables read by ``dataforge.config``.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Field:
    key: str
    label: str
    kind: str  # text | secret | number | range | toggle | select | driver | path
    default: str = ""
    help: str = ""
    choices: tuple[tuple[str, str], ...] = ()  # (value, label)
    placeholder: str = ""
    restart: bool = False                      # applies only after a restart
    show_if: tuple[str, str] | None = None     # (key, value): shown only when that field has that value
    min: float | None = None
    max: float | None = None
    step: float | None = None
    unit: str = ""


@dataclass(frozen=True)
class Group:
    id: str
    title: str
    description: str
    fields: tuple[Field, ...]


GROUPS: tuple[Group, ...] = (
    Group("database", "Database", "Where imports are written. Test the connection before you save.", (
        Field("DB_SERVER", "Server", "text", placeholder="sql01  or  sql01\\INSTANCE,1433",
              help="Host name or address of the SQL Server, with an optional instance and port."),
        Field("DB_NAME", "Database", "text", placeholder="crm"),
        Field("DB_AUTH", "Sign in with", "select", "sql", choices=(
            ("sql", "SQL login (user name and password)"),
            ("windows", "Windows account the app runs as"),
        ), help="On IIS, Windows sign-in uses the app pool identity — grant that account access in SQL Server."),
        Field("DB_USER", "User", "text", show_if=("DB_AUTH", "sql")),
        Field("DB_PASSWORD", "Password", "secret", show_if=("DB_AUTH", "sql"),
              help="Never shown again after saving. Leave empty to keep the saved password."),
        Field("DB_DRIVER", "ODBC driver", "driver", "ODBC Driver 17 for SQL Server",
              help="The SQL Server ODBC drivers installed on this machine."),
        Field("DB_ENCRYPT", "Encrypt the connection", "toggle", "false"),
        Field("DB_TRUST_SERVER_CERTIFICATE", "Trust the server certificate", "toggle", "true",
              help="Turn off if the server has a certificate from a trusted authority."),
        Field("DB_TIMEOUT", "Login timeout", "number", "15", min=1, max=300, unit="seconds"),
        Field("DB_CONNECTION_STRING", "Full connection string", "secret",
              help="Advanced. When set, it replaces every other database setting above."),
    )),
    Group("imports", "Import defaults", "What the Import page starts with. People can still change these per import.", (
        Field("DEFAULT_SCHEMA", "Default schema", "text", "dbo",
              help="A table name without a schema, like 'Contacts', goes into this schema."),
        Field("DEFAULT_IMPORT_MODE", "Default mode", "select", "append", choices=(
            ("append", "Append — add rows after the existing ones"),
            ("replace", "Replace — empty the table first"),
        )),
        Field("DEFAULT_PREVIEW_ROWS", "Preview rows", "select", "25",
              choices=tuple((n, f"{n} rows") for n in ("10", "25", "50", "100"))),
        Field("FUZZY_MATCH_THRESHOLD", "Column suggestion strictness", "range", "0.65", min=0.3, max=1.0, step=0.05,
              help="How similar a file column's name must be to a table column's before it's suggested. "
                   "Higher means fewer, safer suggestions."),
    )),
    Group("types", "Data types & reading", "How files are read, and which SQL types new tables get.", (
        Field("NEW_COLUMN_TYPES", "Column types for new tables", "select", "infer", choices=(
            ("infer", "Detect from the data — INT, DECIMAL, DATE, BIT…"),
            ("text", "Always text — every column is NVARCHAR"),
        ), help="Either way, you can change the type of any column before importing."),
        Field("TEXT_COLUMN_SIZE", "Size of text columns", "select", "max", choices=(
            ("max", "NVARCHAR(MAX) — any length"),
            ("fit", "Fit the data — NVARCHAR(50), (255), (4000)…"),
        ), help="Fitted sizes leave room above the longest value, but later imports with longer text will be rejected."),
        Field("NULL_VALUES", "Also treat as empty", "text", placeholder="NULL, N/A, -",
              help="Comma-separated cell values imported as NULL (not case-sensitive). Empty cells are always NULL."),
        Field("CSV_ENCODING", "CSV encoding", "select", "auto", choices=(
            ("auto", "Detect — UTF-8, then Windows (cp1252)"),
            ("utf-8", "UTF-8"), ("cp1252", "Windows Western (cp1252)"), ("latin-1", "Latin-1"), ("utf-16", "UTF-16"),
        )),
        Field("CSV_DELIMITER", "CSV delimiter", "select", "auto", choices=(
            ("auto", "Detect from the header row"), ("comma", "Comma ,"), ("semicolon", "Semicolon ;"),
            ("tab", "Tab"), ("pipe", "Pipe |"),
        )),
    )),
    Group("appearance", "Appearance", "The look everyone gets until they pick their own in the top bar.", (
        Field("UI_THEME", "Default theme", "select", "system", choices=(
            ("system", "Match the device"), ("light", "Light"), ("dark", "Dark"),
        )),
    )),
    Group("storage", "Uploads & storage", "Files waiting to be imported, the import history and the logs.", (
        Field("MAX_UPLOAD_MB", "Largest upload", "number", "50", min=1, max=2048, unit="MB",
              help="On IIS, re-run install.ps1 after raising this so IIS accepts the bigger requests too."),
        Field("UPLOAD_RETENTION_HOURS", "Delete unused uploads after", "number", "24", min=1, max=720, unit="hours"),
        Field("LOG_LEVEL", "Log detail", "select", "info", choices=(
            ("debug", "Debug — everything"), ("info", "Info"), ("warning", "Warnings and errors"), ("error", "Errors only"),
        )),
        Field("INSTANCE_DIR", "Data folder", "path", "instance", restart=True,
              help="Uploads and import history. Relative paths start at the project folder."),
        Field("LOG_DIR", "Log folder", "path", "logs", restart=True),
    )),
    Group("hosting", "Hosting", "How DataForge is reached. install.ps1 normally sets this for you.", (
        Field("URL_PREFIX", "URL prefix", "text", placeholder="/dataforge", restart=True,
              help="The path when DataForge runs under another site, e.g. /dataforge for http://localhost/dataforge."),
    )),
)

FIELDS: dict[str, Field] = {f.key: f for g in GROUPS for f in g.fields}

# Changing any of these sends the credentials somewhere new, so the password must be typed again.
CONNECTION_TARGET_KEYS = ("DB_SERVER", "DB_NAME", "DB_USER", "DB_DRIVER", "DB_AUTH")
