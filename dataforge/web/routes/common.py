"""Small helpers shared by the route modules."""

import math

from flask import abort, request

from ...core.types import to_text


def json_body() -> dict:
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        abort(400, "Expected a JSON object.")
    return data


def cell_to_json(value):
    """A cell as the preview shows it — the same text a text column would receive."""
    if value is None:
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return to_text(value)


def frame_to_json(df) -> dict:
    return {
        "columns": [str(c) for c in df.columns],
        "rows": [[cell_to_json(v) for v in row] for row in df.itertuples(index=False, name=None)],
    }
