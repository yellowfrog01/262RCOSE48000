"""Call-linked fanout and source sidecars for GEO diagnostic tracing."""

from __future__ import annotations

import re
from typing import Dict, List, Sequence, Tuple


FINAL_CITATION_STAGES = {
    "inline_citation",
    "provider_reference",
    "grounding_chunk",
}
FINAL_CITATION_NONE_STAGE = "final_citation_none"


def _text(value) -> str:
    return "" if value is None else str(value).strip()


def _run_number(value) -> str:
    raw = _text(value)
    if not raw:
        return ""
    try:
        return str(int(float(raw)))
    except ValueError:
        return raw


def _call_metadata(record: Dict) -> Dict[str, str]:
    prompt_id = _text(record.get("prompt_id"))
    intent_id = _text(record.get("intent_id"))
    engine = _text(record.get("engine")).lower()
    run_number = _run_number(record.get("run_number"))
    call_key = _text(record.get("call_key"))
    if not call_key and prompt_id and engine and run_number:
        call_key = f"{prompt_id}|{engine}|{run_number}"
    return {
        "call_key": call_key,
        "prompt_id": prompt_id,
        "analysis_intent_id": (
            _text(record.get("analysis_intent_id")) or intent_id or prompt_id
        ),
        "category_code": _text(record.get("category_code")),
        "subcategory": _text(record.get("subcategory")),
        "engine": engine,
        "run_number": run_number,
        "call_status": _text(record.get("status")) or "legacy_unknown",
        "fanout_observation_status": (
            _text(record.get("fanout_observation_status")) or "legacy_unknown"
        ),
        "retrieval_observation_status": (
            _text(record.get("retrieval_observation_status")) or "legacy_unknown"
        ),
        "citation_observation_status": (
            _text(record.get("citation_observation_status")) or "legacy_unknown"
        ),
        "observed_at": _text(
            record.get("completed_at")
            or record.get("requested_at")
            or record.get("timestamp")
            or record.get("audit_start")
        ),
    }


def _query_type(query: str) -> str:
    return "site_operator" if re.search(r"(?:^|\s)site:\S+", query, re.IGNORECASE) else "actual_subquery"


def latest_call_records(records: Sequence[Dict]) -> List[Dict]:
    """Return the latest terminal record per call while retaining stable order."""
    latest: Dict[str, Tuple[int, Dict]] = {}
    unbound: List[Tuple[int, Dict]] = []
    for index, record in enumerate(records):
        meta = _call_metadata(record)
        identity = meta["call_key"] or ":".join(
            [meta["engine"], meta["prompt_id"], meta["run_number"]]
        )
        if identity.strip(":"):
            latest[identity] = (index, record)
        else:
            unbound.append((index, record))
    return [
        record
        for _index, record in sorted([*latest.values(), *unbound], key=lambda item: item[0])
    ]


def build_fanout_by_call(records: Sequence[Dict]) -> List[Dict]:
    """Preserve fanout call context and explicit hidden/not-triggered states."""
    output: List[Dict] = []
    seen: set[Tuple[str, str, str]] = set()
    for record in latest_call_records(records):
        meta = _call_metadata(record)
        call_identity = meta["call_key"] or ":".join(
            [meta["engine"], meta["prompt_id"], meta["run_number"]]
        )
        status = meta["fanout_observation_status"]
        queries = []
        for raw in record.get("fanout_queries") or []:
            query = _text(raw)
            if query and query not in queries:
                queries.append(query)
        for query in queries:
            query_type = _query_type(query)
            key = call_identity, query_type, query
            if key in seen:
                continue
            seen.add(key)
            output.append({
                **meta,
                "raw_query": query,
                "query_type": query_type,
                "observation_status": status,
            })

        if meta["engine"] == "searchapi":
            original = _text(record.get("prompt_text"))
            key = call_identity, "original_query", original
            if original and key not in seen:
                seen.add(key)
                output.append({
                    **meta,
                    "raw_query": original,
                    "query_type": "original_query",
                    "observation_status": "observed",
                })

        if not queries:
            key = call_identity, "actual_subquery", ""
            if key not in seen:
                seen.add(key)
                output.append({
                    **meta,
                    "raw_query": "",
                    "query_type": "actual_subquery",
                    "observation_status": status,
                })
    return output


def build_citations_by_call(records: Sequence[Dict]) -> List[Dict]:
    """Preserve full source URLs and their stage without rewriting legacy meaning."""
    output: List[Dict] = []
    for record in latest_call_records(records):
        meta = _call_metadata(record)
        sources = [
            source
            for source in (record.get("source_observations") or [])
            if isinstance(source, dict)
        ]
        if not sources:
            legacy = [
                citation
                for citation in (record.get("citations") or [])
                if isinstance(citation, dict) and _text(citation.get("url"))
            ]
            sources = [
                {
                    "url": citation.get("url"),
                    "title": citation.get("title"),
                    "stage": "legacy_unknown",
                    "provider_semantics": "legacy.citations",
                    "observation_status": "legacy_unknown",
                }
                for citation in legacy
            ]

        seen = set()
        has_final_citation = False
        for source in sources:
            url = _text(source.get("url"))
            stage = _text(source.get("stage")) or "legacy_unknown"
            key = url, stage
            if not url or key in seen:
                continue
            seen.add(key)
            if stage in FINAL_CITATION_STAGES:
                has_final_citation = True
            output.append({
                **meta,
                "url": url,
                "domain": _domain(url),
                "title": _text(source.get("title")),
                "source_stage": stage,
                "provider_semantics": _text(source.get("provider_semantics")),
                "observation_status": (
                    _text(source.get("observation_status")) or "observed"
                ),
            })

        # A retrieved search result is not a final citation. Preserve the
        # observed-empty final stage even when retrieval rows exist, otherwise
        # the sidecar cannot distinguish "citation surface observed, zero final
        # citations" from a hidden/unknown citation surface.
        if meta["citation_observation_status"] == "observed" and not has_final_citation:
            output.append({
                **meta,
                "url": "",
                "domain": "",
                "title": "",
                "source_stage": FINAL_CITATION_NONE_STAGE,
                "provider_semantics": "call.citation_observation_status",
                "observation_status": "not_observed",
            })
        elif not sources:
            output.append({
                **meta,
                "url": "",
                "domain": "",
                "title": "",
                "source_stage": "",
                "provider_semantics": "call.citation_observation_status",
                "observation_status": meta["citation_observation_status"],
            })
    return output


def _domain(url: str) -> str:
    from urllib.parse import urlparse

    parsed = urlparse(url if "://" in url else f"https://{url}")
    host = (parsed.hostname or "").lower()
    return host[4:] if host.startswith("www.") else host
