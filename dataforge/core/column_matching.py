"""Suggest and validate mappings from file columns to SQL table columns."""

from collections import Counter
from dataclasses import dataclass
from difflib import SequenceMatcher

FUZZY_THRESHOLD = 0.65


@dataclass(frozen=True)
class ColumnMatch:
    column: str
    score: float
    exact: bool

    @property
    def label(self) -> str:
        return "Exact match" if self.exact else f"Fuzzy {self.score:.0%}"


def fuzzy_match(name: str, candidates, threshold: float = FUZZY_THRESHOLD):
    """Return (best candidate, score), or (None, 0.0) when nothing reaches ``threshold``."""
    best_name, best_score = None, 0.0
    name_lower = name.lower()
    for candidate in candidates:
        score = SequenceMatcher(None, name_lower, candidate.lower()).ratio()
        if score > best_score:
            best_name, best_score = candidate, score
    return (best_name, best_score) if best_score >= threshold else (None, 0.0)


def auto_match_columns(file_columns, sql_columns, threshold: float = FUZZY_THRESHOLD) -> dict[str, ColumnMatch]:
    """Suggest a SQL column for each file column: case-insensitive exact matches first, then the
    strongest fuzzy matches. Each SQL column is suggested at most once, so suggestions never collide."""
    matches: dict[str, ColumnMatch] = {}
    taken: set[str] = set()

    by_lower: dict[str, str] = {}
    for sql_col in sql_columns:
        by_lower.setdefault(sql_col.lower(), sql_col)
    for file_col in file_columns:
        exact = by_lower.get(file_col.lower())
        if exact and exact not in taken:
            matches[file_col] = ColumnMatch(exact, 1.0, True)
            taken.add(exact)

    candidates = []
    for file_col in file_columns:
        if file_col in matches:
            continue
        for sql_col in sql_columns:
            if sql_col in taken:
                continue
            score = SequenceMatcher(None, file_col.lower(), sql_col.lower()).ratio()
            if score >= threshold:
                candidates.append((score, file_col, sql_col))
    for score, file_col, sql_col in sorted(candidates, key=lambda c: -c[0]):
        if file_col not in matches and sql_col not in taken:
            matches[file_col] = ColumnMatch(sql_col, score, False)
            taken.add(sql_col)
    return matches


def find_duplicate_targets(mapping: dict[str, str | None]) -> list[str]:
    """SQL columns that more than one file column is mapped to."""
    counts = Counter(target for target in mapping.values() if target)
    return sorted(target for target, n in counts.items() if n > 1)


def validate_mapping(mapping: dict[str, str | None], sql_columns) -> None:
    """Raise ValueError if the mapping targets unknown or duplicate SQL columns."""
    known = set(sql_columns)
    unknown = sorted({t for t in mapping.values() if t and t not in known})
    if unknown:
        raise ValueError(f"Mapping targets columns that don't exist in the table: {', '.join(unknown)}")
    duplicates = find_duplicate_targets(mapping)
    if duplicates:
        raise ValueError(f"Duplicate mapping: {', '.join(duplicates)}")
