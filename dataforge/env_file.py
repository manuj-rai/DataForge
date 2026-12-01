"""Update keys in a ``.env`` file in place, keeping comments, blank lines and key order."""

import re
from pathlib import Path

_ASSIGNMENT = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=")
_BARE_SAFE = re.compile(r"^[^\s#'\"\\]+$")


def format_value(value: str) -> str:
    """Write a value so python-dotenv reads it back unchanged (read with interpolate=False)."""
    if "\n" in value or "\r" in value:
        raise ValueError("Values can't contain line breaks.")
    if value == "" or _BARE_SAFE.match(value):
        return value
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def update_env_file(path: Path, updates: dict[str, str | None]) -> None:
    """Set each key to its value, or remove it when the value is None.

    A key that already exists is rewritten where it is (later duplicates are dropped);
    new keys are appended at the end. The file is replaced atomically.
    """
    path = Path(path)
    lines = path.read_text(encoding="utf-8-sig").splitlines() if path.exists() else []
    pending = dict(updates)
    out: list[str] = []
    for line in lines:
        match = _ASSIGNMENT.match(line)
        if not match or match.group(1) not in updates:
            out.append(line)
            continue
        key = match.group(1)
        if key in pending:
            value = pending.pop(key)
            if value is not None:
                out.append(f"{key}={format_value(value)}")
        # else: a duplicate assignment of a key we already wrote — drop it

    additions = [f"{key}={format_value(value)}" for key, value in pending.items() if value is not None]
    if additions:
        if out and out[-1].strip():
            out.append("")
        out.extend(additions)

    content = "\n".join(out) + "\n"
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text(content, encoding="utf-8")
        tmp.replace(path)
    except PermissionError:
        # On IIS the app pool may be allowed to modify .env but not to create files beside it.
        tmp.unlink(missing_ok=True)
        path.write_text(content, encoding="utf-8")
