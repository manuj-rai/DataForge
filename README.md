# DataForge

**Forge spreadsheets into SQL Server tables.**

DataForge is a small self-hosted web app for getting Excel and CSV files into SQL Server. Drop in a file, check the cleaned preview, confirm where each column goes, and import. Every import is recorded.

![DataForge — mapping file columns to an existing table](docs/screenshot.png)

## Features

- **Drop a file anywhere on the page:** `.xlsx`, `.xls` or `.csv`, and pick the sheet of a multi-sheet workbook. The preview shows the data exactly as it will be sent: names in `lower_snake_case`, text trimmed, blanks as `NULL`, and `Ph:` prefixes stripped from phone columns.
- **Faithful reading.** CSV cells are read as written, so `01234` keeps its leading zero and `NA` stays `NA`. Whole numbers never turn into `1001.0`. The encoding (UTF-8, then Windows cp1252) and the delimiter (`,` `;` tab `|`) are detected.
- **Existing tables.** Every file column is matched to a SQL column:
  - Exact names are matched first, then similar names are suggested, each table column at most once.
  - You review the suggestions or override any of them; a filter narrows the list to what needs review.
  - DataForge warns when values won't fit, e.g. text going into an `INT` column or values longer than `nvarchar(50)`.
  - Identity, computed and rowversion columns are never offered. Required (`NOT NULL`, no default) columns must be mapped.
  - Duplicate targets block the import. Table columns the file won't fill are listed.
- **New tables with real types.** Column types (`INT`, `BIGINT`, `DECIMAL(p,s)`, `DATE`, `DATETIME2`, `BIT`, `NVARCHAR`…) are detected from every row, and you can change any of them before importing. You choose which columns to include.
- **A plain-language plan** next to the Import button says what will happen, e.g. "Delete every row now in dbo.Contacts → Insert 1,234 rows".
- **Append or Replace.** Replace truncates and inserts in one transaction, so a failed insert keeps the original rows.
- **Background imports with live progress.** Rows are inserted in batches. In Append mode, rows SQL Server rejects are skipped, and the first few are shown with their row number and reason. An import where every row is rejected counts as failed, and the file is kept so you can fix the mapping and retry.
- **History** of every import, filterable by result and searchable, with CSV export.
- **Settings page:** edit the configuration in the browser, test the connection with unsaved values, and save. Most changes apply immediately. Maintenance tools view the server log, delete stored uploads and clear the history.
- **Light, dark or match the device**, from the sidebar. Each browser remembers its choice; `UI_THEME` sets the default.
- **IIS-ready.** DataForge can run as an application under an existing site (`http://localhost/dataforge`) or as a site of its own.

## Quick start

Requires Python 3.10+ and the [Microsoft ODBC Driver for SQL Server](https://learn.microsoft.com/sql/connect/odbc/download-odbc-driver-for-sql-server) (17 or 18).

```powershell
git clone https://github.com/manuj-rai/dataforge.git
cd dataforge
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt

copy .env.example .env        # then fill in DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD…
python serve.py --check       # tests the database connection
python serve.py               # http://127.0.0.1:8000
```

…or skip editing `.env`: start DataForge, open **Settings**, fill in the Database section, press **Test connection**, then **Save changes**.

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
| `NEW_COLUMN_TYPES`                            | `infer`                         | New tables: `infer` detects SQL types from the data · `text` makes every column `NVARCHAR`  |
| `TEXT_COLUMN_SIZE`                            | `max`                           | Text columns of new tables: `max` = `NVARCHAR(MAX)` · `fit` = sized to the data, e.g. `NVARCHAR(255)` |
| `NULL_VALUES`                                 | —                                | Extra cell values imported as `NULL`, e.g. `NULL, N/A, -`                                     |
| `CSV_ENCODING`, `CSV_DELIMITER`             | `auto`, `auto`                | CSV reading. Encoding: `auto` or a codec such as `cp1252`. Delimiter: `auto`, `comma`, `semicolon`, `tab`, `pipe` |
| `MAX_UPLOAD_MB`                               | `50`                            | Upload size limit                                                                                  |
| `UPLOAD_RETENTION_HOURS`                      | `24`                            | Unused uploads are deleted after this long                                                         |
| `INSTANCE_DIR`, `LOG_DIR`                   | `instance`, `logs`            | Uploads + history, and log files                                                                   |
| `LOG_LEVEL`                                   | `info`                          | `debug`, `info`, `warning` or `error`                                                      |
| `UI_THEME`                                    | `system`                        | Default theme: `system`, `light` or `dark`                                                   |
| `SETTINGS_EDITABLE`                           | `true`                          | Allow editing settings and using the maintenance tools in the browser                             |
| `URL_PREFIX`                                  | —                                | Path prefix when hosted under a parent site, e.g. `/dataforge` (set by `install.ps1`)          |

**Changing settings.** The Settings page validates each change, writes it to `.env`, and applies it straight away. The exceptions are `INSTANCE_DIR`, `LOG_DIR` and `URL_PREFIX`, which take effect after a restart (on IIS, recycle the app pool). Values set as real environment variables are shown read-only, since they override `.env`. If you edit `.env` by hand instead, restart DataForge to pick up the change. Values are read literally, with no `${VAR}` expansion.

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
5. grants the app pool identity read access to the project, write access to `instance\` and `logs\`, and modify access to `.env` (so the Settings page can save). `.env` is then readable only by administrators, SYSTEM, the app pool and the account that ran the script.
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
- Anyone who can open the Settings page can also change the database connection. Once it's configured, set `SETTINGS_EDITABLE=false` in `.env` to lock the page and the maintenance tools. They can only be unlocked again by editing the file.
- Passwords are write-only: the browser is only told whether one is set. Changing the server, database, user or driver requires typing the password again, so a saved password is never sent to a new server.
- `.env` holds the database password. It's git-ignored, and `install.ps1` makes it readable only by administrators, SYSTEM, the app pool identity and the account that ran the script.
- Every `POST`, `PUT` and `DELETE` request must carry an `X-Requested-With` header, which blocks cross-site form submissions. Pages also can't be framed by another site.

## Project layout

```
dataforge/
  config.py          settings from environment / .env
  env_file.py        edits .env in place (comments and order kept)
  core/              file reading, cleaning, type detection, column matching (pure logic)
  db/                SQL Server client and connection strings
  services/          the import workflow and import history
  web/               Flask app
    routes/          pages, import API, settings API, maintenance API
    templates/       Jinja templates
    static/          CSS, JS (ES modules), logo
    settings_catalog.py  every setting the Settings page shows
    runtime.py       applies saved settings to the running app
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
