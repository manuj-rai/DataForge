"""DataForge — forge spreadsheets into SQL Server tables.

A small self-hosted web tool for importing Excel / CSV files into SQL Server.

Package layout:
    config.py   settings from environment variables / .env
    core/       file reading, data cleaning, column matching (pure logic)
    db/         SQL Server access
    services/   the import workflow and import history
    web/        Flask app: pages, JSON API, background jobs
"""

__version__ = "2.2.0"
APP_NAME = "DataForge"
APP_TAGLINE = "Excel & CSV → SQL Server"
