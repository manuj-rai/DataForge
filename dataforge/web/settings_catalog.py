"""Every setting the Settings page shows: how to label, explain, group and edit it.

The keys are the environment variables read by ``dataforge.config``. A choice label may hold a
title and a description separated by " — " (shown as a card's title and its smaller text).
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Field:
    key: str
    label: str
    kind: str  # text | secret | number | range | toggle | select | choice (cards) | driver | path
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
    wide: bool = False                         # takes the full width of the section
    advanced: bool = False                     # tucked under "Advanced"


@dataclass(frozen=True)
class Group:
    id: str
    title: str
    description: str
    icon: str      # a symbol id in base.html, without the "i-" prefix
    summary: str   # one line under the title in the section list
    fields: tuple[Field, ...]


GROUPS: tuple[Group, ...] = (
    Group("database", "Database", "Where imports are written. Test the connection before you save.", "database",
          "Server and sign-in", (
              Field("DB_SERVER", "Server", "text", placeholder="sql01  or  sql01\\INSTANCE,1433",
                    help="Host name or address, with an optional instance and port."),
              Field("DB_NAME", "Database", "text", placeholder="crm"),
              Field("DB_AUTH", "Sign in with", "choice", "sql", wide=True, choices=(
                  ("sql", "SQL login — a user name and password"),
                  ("windows", "Windows account — the identity DataForge runs as"),
              ), help="On IIS, the Windows account is the app pool identity — grant it access in SQL Server."),
              Field("DB_USER", "User", "text", show_if=("DB_AUTH", "sql")),
              Field("DB_PASSWORD", "Password", "secret", show_if=("DB_AUTH", "sql"),
                    help="Never shown again. Leave empty to keep the saved one."),
              Field("DB_DRIVER", "ODBC driver", "driver", "ODBC Driver 17 for SQL Server", wide=True,
                    help="The SQL Server ODBC drivers installed on this machine."),
              Field("DB_ENCRYPT", "Encrypt the connection", "toggle", "false", advanced=True),
              Field("DB_TRUST_SERVER_CERTIFICATE", "Trust the server certificate", "toggle", "true", advanced=True,
                    help="Turn off when the server's certificate comes from a trusted authority."),
              Field("DB_TIMEOUT", "Login timeout", "number", "15", min=1, max=300, unit="seconds", advanced=True),
              Field("DB_CONNECTION_STRING", "Full connection string", "secret", wide=True, advanced=True,
                    help="When set, it replaces every other database setting."),
          )),
    Group("imports", "Import defaults", "What the Import page starts with. People can still change these per import.",
          "import", "Starting values for imports", (
              Field("DEFAULT_SCHEMA", "Default schema", "text", "dbo",
                    help="A table name without a schema, like 'Contacts', goes here."),
              Field("DEFAULT_PREVIEW_ROWS", "Preview rows", "select", "25",
                    choices=tuple((n, f"{n} rows") for n in ("10", "25", "50", "100"))),
              Field("DEFAULT_IMPORT_MODE", "Default mode", "choice", "append", wide=True, choices=(
                  ("append", "Append — add rows after the existing ones"),
                  ("replace", "Replace — empty the table first"),
              )),
              Field("FUZZY_MATCH_THRESHOLD", "Column suggestion strictness", "range", "0.65", min=0.3, max=1.0, step=0.05,
                    wide=True, help="How alike a file column's name must be to a table column's before it's suggested. "
                                    "Higher means fewer, safer suggestions."),
          )),
    Group("types", "Data types & reading", "How files are read, and which SQL types new tables get.", "review",
          "Column types, CSV reading", (
              Field("NEW_COLUMN_TYPES", "Column types for new tables", "choice", "infer", wide=True, choices=(
                  ("infer", "Detect from the data — INT, DECIMAL, DATE, BIT…"),
                  ("text", "Always text — every column is NVARCHAR"),
              ), help="Either way, you can change any column's type before importing."),
              Field("TEXT_COLUMN_SIZE", "Size of text columns", "choice", "max", wide=True, choices=(
                  ("max", "NVARCHAR(MAX) — any length"),
                  ("fit", "Fit the data — NVARCHAR(50), (255), (4000)…"),
              ), help="Fitted sizes leave room above the longest value, but later imports with longer text are rejected."),
              Field("NULL_VALUES", "Also treat as empty", "text", placeholder="NULL, N/A, -", wide=True,
                    help="Comma-separated values imported as NULL (not case-sensitive). Empty cells are always NULL."),
              Field("CSV_ENCODING", "CSV encoding", "select", "auto", choices=(
                  ("auto", "Detect (UTF-8, then Windows)"),
                  ("utf-8", "UTF-8"), ("cp1252", "Windows Western (cp1252)"), ("latin-1", "Latin-1"), ("utf-16", "UTF-16"),
              )),
              Field("CSV_DELIMITER", "CSV delimiter", "select", "auto", choices=(
                  ("auto", "Detect from the header row"), ("comma", "Comma ,"), ("semicolon", "Semicolon ;"),
                  ("tab", "Tab"), ("pipe", "Pipe |"),
              )),
          )),
    Group("appearance", "Appearance", "The look everyone gets until they pick their own in the sidebar.", "light",
          "Default theme", (
              Field("UI_THEME", "Default theme", "choice", "system", wide=True, choices=(
                  ("system", "Match the device — light or dark, like the computer"),
                  ("light", "Light"), ("dark", "Dark"),
              )),
          )),
    Group("storage", "Uploads & storage", "Files waiting to be imported, the import history and the logs.", "folder",
          "Uploads, history and logs", (
              Field("MAX_UPLOAD_MB", "Largest upload", "number", "50", min=1, max=2048, unit="MB",
                    help="On IIS, re-run install.ps1 after raising this."),
              Field("UPLOAD_RETENTION_HOURS", "Delete unused uploads after", "number", "24", min=1, max=720, unit="hours"),
              Field("LOG_LEVEL", "Log detail", "select", "info", choices=(
                  ("debug", "Debug — everything"), ("info", "Info"), ("warning", "Warnings and errors"), ("error", "Errors only"),
              )),
              Field("INSTANCE_DIR", "Data folder", "path", "instance", restart=True, wide=True, advanced=True,
                    help="Uploads and import history. Relative paths start at the project folder."),
              Field("LOG_DIR", "Log folder", "path", "logs", restart=True, wide=True, advanced=True),
          )),
    Group("hosting", "Hosting", "How DataForge is reached. install.ps1 normally sets this for you.", "globe",
          "URL prefix on IIS", (
              Field("URL_PREFIX", "URL prefix", "text", placeholder="/dataforge", restart=True, wide=True,
                    help="The path when DataForge runs under another site, e.g. /dataforge for http://localhost/dataforge."),
          )),
)

FIELDS: dict[str, Field] = {f.key: f for g in GROUPS for f in g.fields}

# Changing any of these sends the credentials somewhere new, so the password must be typed again.
CONNECTION_TARGET_KEYS = ("DB_SERVER", "DB_NAME", "DB_USER", "DB_DRIVER", "DB_AUTH")
