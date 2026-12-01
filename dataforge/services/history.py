"""Append-only log of finished imports (JSON Lines), shown on the History page."""

import json
import logging
import threading
from pathlib import Path

logger = logging.getLogger(__name__)


class ImportHistory:
    def __init__(self, path: Path, keep: int = 500):
        self.path = Path(path)
        self.keep = keep
        self._lock = threading.Lock()

    def record(self, entry: dict) -> None:
        line = json.dumps(entry, ensure_ascii=False, default=str)
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            lines = self._read_lines()
            lines.append(line)
            # Rewrite only when it has grown well past the limit, so most writes stay cheap appends.
            if len(lines) > self.keep * 2:
                self._write_lines(lines[-self.keep:])
            else:
                with self.path.open("a", encoding="utf-8") as f:
                    f.write(line + "\n")

    def recent(self, limit: int = 100) -> list[dict]:
        with self._lock:
            lines = self._read_lines()
        entries = []
        for line in reversed(lines):
            try:
                entries.append(json.loads(line))
            except json.JSONDecodeError:
                logger.warning("Skipping corrupt history line")
            if len(entries) >= limit:
                break
        return entries

    def count(self) -> int:
        with self._lock:
            return len(self._read_lines())

    def clear(self) -> int:
        """Delete every entry. Returns how many there were."""
        with self._lock:
            removed = len(self._read_lines())
            self.path.unlink(missing_ok=True)
        return removed

    def _read_lines(self) -> list[str]:
        if not self.path.exists():
            return []
        return [ln for ln in self.path.read_text(encoding="utf-8").splitlines() if ln.strip()]

    def _write_lines(self, lines: list[str]) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        tmp.replace(self.path)
