import pytest

from dataforge.config import ConfigError, DatabaseConfig, Settings
from dataforge.db import build_connection_string


def test_defaults_when_env_is_empty():
    s = Settings.from_env({})
    assert not s.database.is_configured
    assert s.imports.schema == "dbo" and s.imports.mode == "append"
    assert s.max_upload_mb == 50
    assert s.upload_dir == s.instance_dir / "uploads"


def test_reads_values():
    s = Settings.from_env({
        "DB_SERVER": "sql01", "DB_NAME": "crm", "DB_USER": "u", "DB_PASSWORD": "p",
        "DB_ENCRYPT": "yes", "DEFAULT_SCHEMA": "staging", "DEFAULT_IMPORT_MODE": "Replace",
        "DEFAULT_PREVIEW_ROWS": "50", "FUZZY_MATCH_THRESHOLD": "0.8", "MAX_UPLOAD_MB": "200", "INSTANCE_DIR": "var",
    })
    assert s.database.is_configured and s.database.encrypt
    assert (s.imports.schema, s.imports.mode, s.imports.preview_rows, s.imports.fuzzy_threshold) == ("staging", "replace", 50, 0.8)
    assert s.max_upload_mb == 200
    assert s.instance_dir.name == "var" and s.instance_dir.is_absolute()


def test_windows_auth_needs_no_user():
    assert Settings.from_env({"DB_SERVER": "s", "DB_NAME": "d", "DB_AUTH": "windows"}).database.is_configured


@pytest.mark.parametrize(
    "env, message",
    [
        ({"DB_AUTH": "kerberos"}, "DB_AUTH"),
        ({"DB_ENCRYPT": "maybe"}, "DB_ENCRYPT"),
        ({"MAX_UPLOAD_MB": "lots"}, "MAX_UPLOAD_MB"),
        ({"MAX_UPLOAD_MB": "0"}, "MAX_UPLOAD_MB"),
        ({"DEFAULT_PREVIEW_ROWS": "7"}, "DEFAULT_PREVIEW_ROWS"),
        ({"FUZZY_MATCH_THRESHOLD": "2"}, "FUZZY_MATCH_THRESHOLD"),
        ({"DEFAULT_SCHEMA": "dbo; DROP"}, "DEFAULT_SCHEMA"),
    ],
)
def test_invalid_values_raise_clear_errors(env, message):
    with pytest.raises(ConfigError, match=message):
        Settings.from_env(env)


def test_connection_string_sql_login_escapes_special_characters():
    db = DatabaseConfig(server="sql01", name="crm", user="app", password="p;w}d")
    cs = build_connection_string(db)
    assert cs.startswith("DRIVER={ODBC Driver 17 for SQL Server};SERVER=sql01;DATABASE=crm;UID=app;")
    assert "PWD={p;w}}d}" in cs
    assert "Encrypt=no" in cs and "TrustServerCertificate=yes" in cs


def test_connection_string_windows_auth_and_override():
    db = DatabaseConfig(server="sql01", name="crm", auth="windows", user="ignored", password="ignored")
    cs = build_connection_string(db)
    assert "Trusted_Connection=yes" in cs and "UID" not in cs and "PWD" not in cs

    override = DatabaseConfig(connection_string_override="DSN=legacy")
    assert build_connection_string(override) == "DSN=legacy"


@pytest.mark.parametrize("raw, expected", [("", ""), ("/", ""), ("dataforge", "/dataforge"), ("/tools/dataforge/", "/tools/dataforge")])
def test_url_prefix_is_normalised(raw, expected):
    assert Settings.from_env({"URL_PREFIX": raw}).url_prefix == expected


def test_url_prefix_rejects_odd_characters():
    with pytest.raises(ConfigError, match="URL_PREFIX"):
        Settings.from_env({"URL_PREFIX": "/data forge?x=1"})


def test_env_example_is_valid():
    from dataforge.config import PROJECT_ROOT, read_env_file

    s = Settings.from_env(read_env_file(PROJECT_ROOT / ".env.example"))
    assert s.imports.column_types == "infer" and s.settings_editable and s.ui_theme == "system"


def test_new_settings_validate():
    with pytest.raises(ConfigError, match="CSV_ENCODING") as e:
        Settings.from_env({"CSV_ENCODING": "klingon"})
    assert e.value.key == "CSV_ENCODING"
    s = Settings.from_env({"NULL_VALUES": " NULL, n/a ,, - ", "CSV_DELIMITER": "Semicolon", "SETTINGS_EDITABLE": "no"})
    assert s.imports.null_values == ("null", "n/a", "-") and s.imports.csv_delimiter == "semicolon"
    assert not s.settings_editable

