# DataForge

**Forge spreadsheets into SQL Server tables.**

DataForge is a small self-hosted web app for getting Excel and CSV files into SQL Server. Drop in a file, check the cleaned preview, confirm where each column goes, and import. Every import is recorded.

![DataForge — mapping file columns to an existing table](docs/screenshot.png)

## Features

- **Drop a file anywhere on the page:** `.xlsx`, `.xls` or `.csv`. The preview shows the data exactly as it will be sent: names in `lower_snake_case`, text trimmed, blanks as `NULL`, and `Ph:` prefixes stripped from phone columns.
- **Existing tables.** Every file column is matched to a SQL column:
  - Exact names are matched first, then similar names are suggested.
  - You review the suggestions or override any of them.
  - A filter narrows the list to the columns that need review.
  - Duplicate targets block the import.
  - Table columns the file won't fill are listed.
- **New tables** are created automatically with `NVARCHAR(MAX)` columns. You choose which file columns to include.
- **The preview follows the mapping:** each header shows its destination, and skipped columns are hatched.
- **Append or Replace.** Replace truncates and inserts in one transaction, so a failed insert keeps the original rows.
- **Background imports with live progress.** In Append mode, rows that SQL Server rejects are skipped and reported, and the rest still go in.
- **History** of every import, searchable by file or table.
- **Settings page** showing the active configuration (secrets masked) and a connection test.
- **IIS-ready.** DataForge can run as an application under an existing site (`http://localhost/dataforge`) or as a site of its own.

## Quick start

Requires Python 3.10+ and the [Microsoft ODBC Driver for SQL Server](https://learn.microsoft.com/sql/connect/odbc/download-odbc-driver-for-sql-server) (17 or 18).

```powershell
git clone https://github.com/manuj-rai/dataforge.git
cd dataforge
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt

copy .env.example .env        # then fill in DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD
python serve.py --check       # tests the database connection
python serve.py               # http://127.0.0.1:8000
```

## Configuration

DataForge is configured with environment variables, usually through a `.env` file in the project folder. Real environment variables, for example from IIS `web.config`, take precedence. See [`.env.example`](.env.example) for every option.

| Variable                                        | Default                           |                                                                                                    |
| ----------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `DB_SERVER`, `DB_NAME`                      | —                                | SQL Server host and database                                                                       |
| `DB_AUTH`                                     | `sql`                           | `sql` = `DB_USER` / `DB_PASSWORD` · `windows` = the process identity (Trusted_Connection) |
| `DB_DRIVER`                                   | `ODBC Driver 17 for SQL Server` | Any installed SQL Server ODBC driver                                                               |
| `DB_ENCRYPT`, `DB_TRUST_SERVER_CERTIFICATE` | `false`, `true`               | TLS options                                                                                        |
| `DB_CONNECTION_STRING`                        | —                                | Optional full ODBC string. It replaces every other `DB_*` value                                  |
| `DEFAULT_SCHEMA`                              | `dbo`                           | Used when a table name has no schema                                                               |
| `DEFAULT_IMPORT_MODE`                         | `append`                        | `append` or `replace`                                                                          |
| `DEFAULT_PREVIEW_ROWS`                        | `25`                            | `10`, `25`, `50` or `100`                                                                  |
| `FUZZY_MATCH_THRESHOLD`                       | `0.65`                          | How similar a column name must be before it's suggested (0.3–1.0)                                 |
| `MAX_UPLOAD_MB`                               | `50`                            | Upload size limit                                                                                  |
| `UPLOAD_RETENTION_HOURS`                      | `24`                            | Unused uploads are deleted after this long                                                         |
| `INSTANCE_DIR`, `LOG_DIR`                   | `instance`, `logs`            | Uploads + history, and log files                                                                   |
| `URL_PREFIX`                                  | —                                | Path prefix when hosted under a parent site, e.g. `/dataforge` (set by `install.ps1`)          |

Configuration is read once at startup. Restart DataForge after changing it (on IIS, recycle the app pool).

## Hosting on IIS

**Prerequisites**

- IIS, plus the [HttpPlatformHandler](https://www.iis.net/downloads/microsoft/httpplatformhandler) module
- Python 3.10+ installed **for all users**. The per-user Microsoft Store Python can't be run by IIS.
- The ODBC Driver for SQL Server

**Install.** From an elevated PowerShell in the project folder:

```powershell
# as http://localhost/dataforge (an application under "Default Web Site")
.\deploy\iis\install.ps1 -PythonExe "C:\Program Files\Python312\python.exe"

# …or as a site of its own
.\deploy\iis\install.ps1 -PythonExe "C:\Program Files\Python312\python.exe" -AppPath "/" -SiteName DataForge -Port 8085
```

The script:

1. creates `.venv` and installs the requirements
2. creates `.env` from the example if it's missing
3. renders `deploy\iis\site\web.config` from [the template](deploy/iis/web.config.template)
4. creates the app pool (No Managed Code, always running) and the application or site
5. grants the app pool identity read access to the project, and write access to `instance\` and `logs\`
6. restarts the app pool and checks `/healthz`

Add `-EnableWindowsAuth` to require a Windows login.

IIS points at `deploy\iis\site`, a folder that contains only `web.config`. Every request is passed to the Python process, so no project file (`.env` included) can be downloaded.

**Update:** `git pull`, then run `install.ps1` again.

**Troubleshooting:**

- Check `logs\dataforge.log` and `logs\iis-stdout*.log`.
- Open `/healthz`.
- Run `.venv\Scripts\python.exe serve.py --check`.

### Security

- Anyone who can open DataForge can write to the configured database, including **Replace**, which empties a table. Keep it internal and use `-EnableWindowsAuth` or IP restrictions.
- Give the database login only what DataForge needs on the schemas you import into: `SELECT` on the catalog views, `INSERT`, `CREATE TABLE` and `ALTER` (needed for `TRUNCATE`).
- `.env` holds the database password. It's git-ignored, and it should be readable only by administrators and the app pool identity.
- Every `POST` request must carry an `X-Requested-With` header, which blocks cross-site form submissions.

## Project layout

```
dataforge/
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
    prefix.py        serving under a URL prefix (IIS applications)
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

**Manuj Rai** · [manuj.services@gmail.com](mailto:imanujrai7@gmail.com)
