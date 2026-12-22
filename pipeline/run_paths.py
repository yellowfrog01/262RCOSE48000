"""Run-id and run-directory safety contract shared by pipeline entrypoints."""

from __future__ import annotations

import os
import re
from typing import Optional


# Run ids are opaque single path components. A leading alphanumeric character
# rejects the special dot segments and hidden-path aliases; the length cap keeps
# filesystem and log handling bounded.
RUN_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")


def is_safe_run_id(value: object) -> bool:
    run_id = str(value or "")
    return bool(RUN_ID_RE.fullmatch(run_id)) and os.path.basename(run_id) == run_id


def resolve_run_dir(
    runs_dir: str,
    run_id: object,
    *,
    require_directory: bool = False,
) -> Optional[str]:
    """Return a direct, non-symlink child of ``runs_dir`` or ``None``.

    ``realpath`` checks both path traversal and an existing symlink that points
    outside the run root. Existing symlink aliases are rejected even when they
    point to a sibling, so one physical run cannot acquire two identities.
    """
    value = str(run_id or "")
    if not is_safe_run_id(value):
        return None

    root_path = os.path.abspath(runs_dir)
    root = os.path.realpath(root_path)
    candidate = os.path.join(root_path, value)
    if os.path.lexists(candidate) and os.path.islink(candidate):
        return None
    resolved = os.path.realpath(candidate)
    if os.path.dirname(resolved) != root:
        return None
    if require_directory and not os.path.isdir(resolved):
        return None
    # Preserve the caller's lexical root (notably /var vs /private/var on
    # macOS) so persisted relative checkpoint paths stay stable.
    return candidate
