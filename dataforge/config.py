"""Configuration from environment variables.

Values come from the process environment first, then from a ``.env`` file in the project root
(see ``.env.example``). On IIS you can also set them in web.config ``<environmentVariables>``.
"""

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = PROJECT_ROOT / ".env"

IMPORT_MODES = ("append", "replace")
PREVIEW_ROW_CHOICES = (10, 25, 50, 100)


class ConfigError(ValueError):
    """Raised when an environment variable has an invalid value."""


# ── Parsing helpers ──────────────────────────────

def _str(env, key: str, default: str = "") -> str:
    return (env.get(key) or default).strip()


def _int(env, key: str, default: int, minimum: int = 1, maximum: int | None = None) -> int:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ConfigError(f"{key} must be a whole number, got {raw!r}") from None
    if value < minimum or (maximum is not None and value > maximum):
        raise ConfigError(f"{key} must be between {minimum} and {maximum or '∞'}, got {value}")
    return value


def _float(env, key: str, default: float, minimum: float, maximum: float) -> float:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = float(raw)
    except ValueError:
        raise ConfigError(f"{key} must be a number, got {raw!r}") from None
    if not minimum <= value <= maximum:
        raise ConfigError(f"{key} must be between {minimum} and {maximum}, got {value}")
    return value


def _bool(env, key: str, default: bool) -> bool:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    value = raw.strip().lower()
    if value in ("1", "true", "yes", "on"):
        return True
    if value in ("0", "false", "no", "off"):
        return False
    raise ConfigError(f"{key} must be true or false, got {raw!r}")


def _choice(env, key: str, default: str, choices) -> str:
    value = _str(env, key, default).lower()
    if value not in choices:
        raise ConfigError(f"{key} must be one of {', '.join(choices)}, got {value!r}")
    return value


def _path(env, key: str, default: Path) -> Path:
    raw = _str(env, key)
    if not raw:
        return default
    path = Path(raw)
    return path if path.is_absolute() else PROJECT_ROOT / path


# ── Settings ─────────────────────────────────────

@dataclass(frozen=True)
class DatabaseConfig:
    driver: str = "ODBC Driver 17 for SQL Server"
    server: str = ""
    name: str = ""
    auth: str = "sql"  # "sql" (username/password) or "windows" (the app pool / current user's identity)
    user: str = ""
    password: str = field(default="", repr=False)
    encrypt: bool = False
    trust_server_certificate: bool = True
    timeout: int = 15
    connection_string_override: str = field(default="", repr=False)

    @property
    def is_configured(self) -> bool:
        if self.connection_string_override:
            return True
        return bool(self.server and self.name and (self.auth == "windows" or self.user))


@dataclass(frozen=True)
class ImportDefaults:
    schema: str = "dbo"
    mode: str = "append"
    preview_rows: int = 25
    fuzzy_threshold: float = 0.65


@dataclass(frozen=True)
class Settings:
    database: DatabaseConfig = field(default_factory=DatabaseConfig)
    imports: ImportDefaults = field(default_factory=ImportDefaults)
    max_upload_mb: int = 50
    upload_retention_hours: int = 24
    instance_dir: Path = PROJECT_ROOT / "instance"
    log_dir: Path = PROJECT_ROOT / "logs"
    log_level: str = "INFO"
    url_prefix: str = ""  # e.g. "/dataforge" when hosted as an IIS application under a site

    @property
    def upload_dir(self) -> Path:
        return self.instance_dir / "uploads"

    @property
    def history_file(self) -> Path:
        return self.instance_dir / "import-history.jsonl"

    @classmethod
    def from_env(cls, env=None) -> "Settings":
        env = os.environ if env is None else env

        database = DatabaseConfig(
            driver=_str(env, "DB_DRIVER", DatabaseConfig.driver),
            server=_str(env, "DB_SERVER"),
            name=_str(env, "DB_NAME"),
            auth=_choice(env, "DB_AUTH", "sql", ("sql", "windows")),
            user=_str(env, "DB_USER"),
            password=env.get("DB_PASSWORD", ""),  # not stripped: spaces can be part of a password
            encrypt=_bool(env, "DB_ENCRYPT", False),
            trust_server_certificate=_bool(env, "DB_TRUST_SERVER_CERTIFICATE", True),
            timeout=_int(env, "DB_TIMEOUT", 15, maximum=300),
            connection_string_override=_str(env, "DB_CONNECTION_STRING"),
        )

        schema = _str(env, "DEFAULT_SCHEMA", "dbo")
        if not schema.replace("_", "").isalnum():
            raise ConfigError(f"DEFAULT_SCHEMA must contain only letters, digits and underscores, got {schema!r}")

        preview_rows = _int(env, "DEFAULT_PREVIEW_ROWS", 25)
        if preview_rows not in PREVIEW_ROW_CHOICES:
            raise ConfigError(f"DEFAULT_PREVIEW_ROWS must be one of {PREVIEW_ROW_CHOICES}, got {preview_rows}")

        imports = ImportDefaults(
            schema=schema,
            mode=_choice(env, "DEFAULT_IMPORT_MODE", "append", IMPORT_MODES),
            preview_rows=preview_rows,
            fuzzy_threshold=_float(env, "FUZZY_MATCH_THRESHOLD", 0.65, 0.3, 1.0),
        )

        return cls(
            database=database,
            imports=imports,
            max_upload_mb=_int(env, "MAX_UPLOAD_MB", 50, maximum=2048),
            upload_retention_hours=_int(env, "UPLOAD_RETENTION_HOURS", 24, maximum=24 * 30),
            instance_dir=_path(env, "INSTANCE_DIR", PROJECT_ROOT / "instance"),
            log_dir=_path(env, "LOG_DIR", PROJECT_ROOT / "logs"),
            log_level=_choice(env, "LOG_LEVEL", "info", ("debug", "info", "warning", "error")).upper(),
            url_prefix=_url_prefix(env),
        )


def _url_prefix(env) -> str:
    """'/dataforge', 'dataforge/' -> '/dataforge'; '' or '/' -> ''."""
    raw = _str(env, "URL_PREFIX").strip("/")
    if not raw:
        return ""
    if not all(part and all(ch.isalnum() or ch in "-_." for ch in part) for part in raw.split("/")):
        raise ConfigError(f"URL_PREFIX must look like /dataforge, got {raw!r}")
    return "/" + raw


def load_settings(env_file: Path = ENV_FILE) -> Settings:
    """Load ``.env`` (without overriding real environment variables) and parse settings."""
    load_dotenv(env_file, override=False)
    return Settings.from_env()
