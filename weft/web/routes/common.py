"""Small helpers shared by the route modules."""

import math

from flask import abort, request


def json_body() -> dict:
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        abort(400, "Expected a JSON object.")
    return data


def cell_to_json(value):
    if value is None:
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return str(value)


def frame_to_json(df) -> dict:
    return {
        "columns": [str(c) for c in df.columns],
        "rows": [[cell_to_json(v) for v in row] for row in df.itertuples(index=False, name=None)],
    }
