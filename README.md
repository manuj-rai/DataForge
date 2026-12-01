# Weft

**Weave spreadsheets into SQL Server.**

Weft is a small self-hosted web app for getting Excel and CSV files into SQL Server tables. Drop in a file, check the cleaned preview, confirm which column goes where, and import. Every import is recorded.

![Weft — mapping file columns to an existing table](docs/screenshot.png)

## Features

- **Upload** `.xlsx`, `.xls` or `.csv` (drag and drop) and preview the data exactly as it will be sent: column names become `lower_snake_case`, text is trimmed, blanks become `NULL`, and `Ph:` prefixes are stripped from phone columns.
- **Existing tables:** every file column is matched to a SQL column, by exact name first and then by similar name. You review the suggestions, change any of them, or skip a column. Duplicate targets are caught before anything is written.
- **New tables** are created automatically, with `NVARCHAR(MAX)` columns.
- **Append or Replace.** Replace truncates and inserts in a single transaction, so if the insert fails the original rows are kept.
- **Background imports with live progress.** In Append mode, rows that SQL Server rejects are skipped and reported, and the rest still go in.
- **History** of every import: file, table, mode, rows, duration and result.
- **Settings page** showing the active configuration (secrets masked), plus a one-click connection test.
- **Runs on IIS** through HttpPlatformHandler, or anywhere Python runs.

## Quick start

Requires Python 3.10+ and the [Microsoft ODBC Driver for SQL Server](https://learn.microsoft.com/sql/connect/odbc/download-odbc-driver-for-sql-server) (17 or 18).

```powershell
git clone https://github.com/manuj-rai/Excel_Importer.git weft
cd weft
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt

copy .env.example .env        # then fill in DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD
python serve.py --check       # tests the database connection
python serve.py               # http://127.0.0.1:8000
```

## Configuration

Weft is configured with environment variables, usually through a `.env` file in the project folder. Real environment variables (for example from IIS `web.config`) take precedence. See [`.env.example`](.env.example) for every option.

| Variable | Default | |
|---|---|---|
| `DB_SERVER`, `DB_NAME` | — | SQL Server host and database |
| `DB_AUTH` | `sql` | `sql` = `DB_USER` / `DB_PASSWORD` · `windows` = the process identity (Trusted_Connection) |
| `DB_DRIVER` | `ODBC Driver 17 for SQL Server` | Any installed SQL Server ODBC driver |
| `DB_ENCRYPT`, `DB_TRUST_SERVER_CERTIFICATE` | `false`, `true` | TLS options |
| `DB_CONNECTION_STRING` | — | Optional full ODBC string. It replaces every other `DB_*` value |
| `DEFAULT_SCHEMA` | `dbo` | Used when a table name has no schema |
| `DEFAULT_IMPORT_MODE` | `append` | `append` or `replace` |
| `DEFAULT_PREVIEW_ROWS` | `25` | `10`, `25`, `50` or `100` |
| `FUZZY_MATCH_THRESHOLD` | `0.65` | How similar a column name must be before it's suggested (0.3–1.0) |
| `MAX_UPLOAD_MB` | `50` | Upload size limit |
| `UPLOAD_RETENTION_HOURS` | `24` | Unused uploads are deleted after this long |
| `INSTANCE_DIR`, `LOG_DIR` | `instance`, `logs` | Uploads + history, and log files |

Configuration is read once at startup. Restart Weft after changing it (on IIS, recycle the app pool).

## Hosting on IIS

**Prerequisites on the server**

- IIS, plus the [HttpPlatformHandler](https://www.iis.net/downloads/microsoft/httpplatformhandler) module
- Python 3.10+ installed **for all users**. The per-user Microsoft Store Python can't be run by IIS.
- The ODBC Driver for SQL Server

**Install.** From an elevated PowerShell in the project folder:

```powershell
.\deploy\iis\install.ps1 -PythonExe "C:\Program Files\Python312\python.exe" -Port 8085 -EnableWindowsAuth
```

The script:

1. creates `.venv` and installs the requirements
2. creates `.env` from the example if it doesn't exist yet
3. renders `deploy\iis\site\web.config` from [the template](deploy/iis/web.config.template)
4. creates the app pool (No Managed Code, always running) and the site
5. grants the app pool identity read access to the project, and write access to `instance\` and `logs\`

Fill in `.env`, then run the script again.

The IIS site points at `deploy\iis\site`, a folder that contains only `web.config`. Every request is passed to the Python process, so no project file (`.env` included) can be downloaded.

**Update:** `git pull`, then run `install.ps1` again.

**Troubleshooting:** check `logs\importer.log` and `logs\iis-stdout*.log`, open `/healthz`, and run `.venv\Scripts\python.exe serve.py --check`.

### Security

- Anyone who can open Weft can write to the configured database, including **Replace**, which empties a table. Keep the site internal and turn on Windows Authentication (`-EnableWindowsAuth`) or IP restrictions.
- Give the database login only what Weft needs on the schemas you import into: `SELECT` on the catalog views, `INSERT`, `CREATE TABLE` and `ALTER` (needed for `TRUNCATE`).
- `.env` holds the database password. It's git-ignored, and it should be readable only by administrators and the app pool identity.
- Every `POST` request must carry an `X-Requested-With` header, which blocks cross-site form submissions.

## Project layout

```
weft/
  config.py          settings from environment / .env
  core/              file reading, cleaning, column matching (pure logic)
  db/                SQL Server client and connection strings
  services/          the import workflow and import history
  web/               Flask app
    routes/          pages, import API, settings API
    templates/       Jinja templates
    static/          CSS, JS (ES modules), logo
    jobs.py          background import jobs
    uploads.py       temporary upload storage
deploy/iis/          web.config template and install script
tests/               pytest suite
serve.py             entry point (waitress)
```

## Development

```powershell
pip install -r requirements-dev.txt
pytest
```

The tests use an in-memory fake of SQL Server, so they don't need a database.

## Maintainer

**Manuj Rai** · [imanujrai7@gmail.com](mailto:imanujrai7@gmail.com)
