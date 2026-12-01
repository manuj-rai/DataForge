"""Temporary storage for uploaded files.

Files are saved under random ids — the user's filename is never used as a path.
"""

import json
import logging
import re
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from ..core.file_reader import SUPPORTED_EXTENSIONS, file_extension

logger = logging.getLogger(__name__)

_UPLOAD_ID = re.compile(r"^[0-9a-f]{32}$")


class UploadNotFound(KeyError):
    pass


@dataclass(frozen=True)
class StoredUpload:
    id: str
    original_name: str
    path: Path
    size: int


class UploadStore:
    def __init__(self, root: Path, retention_hours: int = 24):
        self.root = Path(root)
        self.retention_seconds = retention_hours * 3600

    def save(self, file_storage) -> StoredUpload:
        original_name = Path(file_storage.filename or "").name
        ext = file_extension(original_name)
        if ext not in SUPPORTED_EXTENSIONS:
            raise ValueError("Unsupported file type. Use .xlsx, .xls or .csv.")

        self.root.mkdir(parents=True, exist_ok=True)
        self.prune()

        upload_id = uuid.uuid4().hex
        path = self.root / f"{upload_id}{ext}"
        file_storage.save(path)
        self._meta_path(upload_id).write_text(json.dumps({"name": original_name}), encoding="utf-8")
        return StoredUpload(upload_id, original_name, path, path.stat().st_size)

    def get(self, upload_id) -> StoredUpload:
        if not isinstance(upload_id, str) or not _UPLOAD_ID.match(upload_id):
            raise UploadNotFound(upload_id)
        path = next((p for p in self.root.glob(f"{upload_id}.*") if p.suffix.lower() in SUPPORTED_EXTENSIONS), None)
        if path is None:
            raise UploadNotFound(upload_id)
        try:
            name = json.loads(self._meta_path(upload_id).read_text(encoding="utf-8"))["name"]
        except (OSError, ValueError, KeyError):
            name = path.name
        try:
            size = path.stat().st_size
        except FileNotFoundError:  # deleted a moment ago
            raise UploadNotFound(upload_id) from None
        return StoredUpload(upload_id, name, path, size)

    def delete(self, upload_id: str) -> None:
        if not isinstance(upload_id, str) or not _UPLOAD_ID.match(upload_id):
            return
        for path in self.root.glob(f"{upload_id}.*"):
            path.unlink(missing_ok=True)

    def list(self) -> list[StoredUpload]:
        """Stored uploads, newest first."""
        if not self.root.exists():
            return []
        found = []
        for path in self.root.iterdir():
            upload_id = path.stem
            if path.suffix.lower() in SUPPORTED_EXTENSIONS and _UPLOAD_ID.match(upload_id):
                try:
                    found.append((path.stat().st_mtime, self.get(upload_id)))
                except (UploadNotFound, OSError):
                    continue
        return [upload for _, upload in sorted(found, key=lambda item: item[0], reverse=True)]

    def modified_at(self, upload: StoredUpload) -> float:
        return upload.path.stat().st_mtime

    def purge(self, keep: set[str] = frozenset()) -> int:
        """Delete every stored upload except the ids in ``keep``. Returns how many were deleted."""
        removed = 0
        for upload in self.list():
            if upload.id not in keep:
                self.delete(upload.id)
                removed += 1
        return removed

    def prune(self) -> None:
        """Delete uploads older than the retention period."""
        if not self.root.exists():
            return
        cutoff = time.time() - self.retention_seconds
        for path in self.root.iterdir():
            try:
                if path.is_file() and path.stat().st_mtime < cutoff:
                    path.unlink()
            except OSError:
                logger.warning("Could not delete stale upload %s", path)

    def _meta_path(self, upload_id: str) -> Path:
        return self.root / f"{upload_id}.meta"
