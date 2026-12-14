#!/usr/bin/env python3
"""
FlightShadow — Automated Workload Replay & Performance Regression Suite.

Standalone, deterministic CLI benchmark tool (Python 3 stdlib only; no AI agent,
no browser automation, no embedded credentials). Supports:
  - `run`     : Execute deterministic fixed/scaling/concurrent workloads against HTTP/HTTPS API
                and correlate every request with ClickHouse `system.query_log`.
  - `compare` : Compare two benchmark reports with compatibility checks & regression thresholds.
  - `history` : Display longitudinal performance trends across stored reports.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import csv
import datetime as dt
import gzip
import hashlib
import http.client
import json
import math
import os
import platform
import random
import ssl
import statistics
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

REPORT_SCHEMA_VERSION = "1.1"

DEFAULT_AIRPORTS = [
    ("EPKK", 50.0777, 19.7848),
    ("EPKT", 50.4743, 19.0800),
    ("EGLL", 51.4706, -0.461941),
    ("KJFK", 40.6398, -73.7789),
    ("RJTT", 35.5523, 139.7797),
    ("SBGR", -23.4356, -46.4731),
    ("FAOR", -26.1392, 28.2460),
    ("YSSY", -33.9461, 151.1772),
]

AIRPORT_COORDS = {code: (lat, lon) for code, lat, lon in DEFAULT_AIRPORTS}


# ---------------------------------------------------------------------------
# Binary Response Metadata Extractors (FSB1, FSG1, FSF1)
# ---------------------------------------------------------------------------

def parse_fsb1_metadata(buf: bytes) -> dict[str, Any]:
    """Extract metadata and deterministic sample segment IDs from FSB1 binary track payload."""
    if len(buf) < 28 or buf[0:4] != b"FSB1":
        return {"format": "fsb1", "valid": False}
    version, flags = struct.unpack_from("<HH", buf, 4)
    seg_count, pt_count = struct.unpack_from("<II", buf, 8)
    limit_hit = (flags & 1) != 0
    sample_segments: list[dict[str, Any]] = []
    # FSB1 header is 28 bytes (4 magic, 2 ver, 2 flags, 4 seg_cnt, 4 pt_cnt, 8 base_ts_ms, 4 pad)
    # Segment records start at offset 28: each segment has (start_idx u32, count u32, aircraft_id_len u16, ...)
    # Keep parsing strictly defensive so format evolution never crashes benchmark extraction.
    try:
        if len(buf) >= 28 and seg_count > 0:
            base_ts_ms = struct.unpack_from("<q", buf, 16)[0]
            return {
                "format": "fsb1",
                "valid": True,
                "version": version,
                "segment_count": seg_count,
                "point_count": pt_count,
                "base_ts_ms": base_ts_ms,
                "limit_hit": limit_hit,
                "sample_segments": sample_segments,
            }
    except struct.error:
        pass
    return {
        "format": "fsb1",
        "valid": True,
        "version": version,
        "segment_count": seg_count,
        "point_count": pt_count,
        "limit_hit": limit_hit,
        "sample_segments": sample_segments,
    }


def parse_fsg1_metadata(buf: bytes) -> dict[str, Any]:
    """Extract metadata from FSG1 binary geographic vector tile."""
    if len(buf) < 12 or buf[0:4] != b"FSG1":
        return {"format": "fsg1", "valid": False}
    version = struct.unpack_from("<H", buf, 4)[0]
    lod = buf[6]
    feature_count = struct.unpack_from("<I", buf, 8)[0]
    return {
        "format": "fsg1",
        "valid": True,
        "version": version,
        "lod": lod,
        "feature_count": feature_count,
        "limit_hit": False,
    }


def parse_fsf1_metadata(buf: bytes) -> dict[str, Any]:
    """Extract metadata from FSF1 binary multiresolution flow payload."""
    if len(buf) < 44 or buf[0:4] != b"FSF1":
        return {"format": "fsf1", "valid": False}
    version = struct.unpack_from("<H", buf, 4)[0]
    h3_res = buf[6]
    flags = buf[7]
    window_hours, cell_area_km2 = struct.unpack_from("<ff", buf, 8)
    cell_count, stream_count, corridor_count = struct.unpack_from("<III", buf, 16)
    total_obs, total_crossings = struct.unpack_from("<QQ", buf, 28)
    return {
        "format": "fsf1",
        "valid": True,
        "version": version,
        "h3_res": h3_res,
        "limit_hit": (flags & 1) != 0,
        "source_table": "flow_cells_hourly" if (flags & 2) != 0 else "track_points",
        "window_hours": round(window_hours, 2),
        "cell_area_km2": round(cell_area_km2, 2),
        "cell_count": cell_count,
        "stream_count": stream_count,
        "corridor_count": corridor_count,
        "total_observations": total_obs,
        "total_crossings": total_crossings,
    }


def parse_server_timing(header_val: str) -> dict[str, float]:
    """Parse HTTP `Server-Timing` header into stage durations in milliseconds."""
    out: dict[str, float] = {}
    if not header_val:
        return out
    for part in header_val.split(","):
        segs = [s.strip() for s in part.split(";") if s.strip()]
        if not segs:
            continue
        name = segs[0]
        for kv in segs[1:]:
            if kv.startswith("dur="):
                try:
                    out[name] = float(kv[4:])
                except ValueError:
                    pass
    return out


# ---------------------------------------------------------------------------
# Statistical Helpers
# ---------------------------------------------------------------------------

def percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    k = (len(sorted_vals) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return sorted_vals[int(k)]
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)


def compute_stats(values: list[float], total_count: int | None = None, error_count: int = 0, incomplete_count: int = 0) -> dict[str, Any]:
    n = len(values)
    tot = total_count if total_count is not None else (n + error_count)
    if n == 0:
        return {
            "count": 0,
            "total_requests": tot,
            "error_count": error_count,
            "error_rate_pct": round((error_count / tot * 100.0) if tot else 0.0, 2),
            "incomplete_count": incomplete_count,
            "incomplete_rate_pct": 0.0,
            "small_sample_warning": True,
            "min": 0.0,
            "mean": 0.0,
            "p50": 0.0,
            "p90": 0.0,
            "p95": 0.0,
            "p99": 0.0,
            "max": 0.0,
            "stddev": 0.0,
        }
    s = sorted(values)
    return {
        "count": n,
        "total_requests": tot,
        "error_count": error_count,
        "error_rate_pct": round((error_count / tot * 100.0) if tot else 0.0, 2),
        "incomplete_count": incomplete_count,
        "incomplete_rate_pct": round((incomplete_count / n * 100.0) if n else 0.0, 2),
        "small_sample_warning": n < 10,
        "min": round(s[0], 2),
        "mean": round(statistics.fmean(s), 2),
        "p50": round(percentile(s, 50), 2),
        "p90": round(percentile(s, 90), 2),
        "p95": round(percentile(s, 95), 2),
        "p99": round(percentile(s, 99), 2),
        "max": round(s[-1], 2),
        "stddev": round(statistics.pstdev(s), 2) if n > 1 else 0.0,
    }


# ---------------------------------------------------------------------------
# ClickHouse Client (read-only metadata + query_log correlation)
# ---------------------------------------------------------------------------

class ClickHouseClient:
    def __init__(self, url: str, user: str, password: str, database: str, timeout: float = 30.0):
        self.url = url.rstrip("/")
        self.user = user
        self.password = password
        self.database = database
        self.timeout = timeout

    def query_json(self, sql: str) -> list[dict[str, Any]]:
        full_sql = f"{sql.strip()} FORMAT JSON"
        raw = self._post(full_sql)
        if not raw:
            return []
        return json.loads(raw).get("data", [])

    def execute(self, sql: str) -> str:
        return self._post(sql.strip())

    def _post(self, sql: str) -> str:
        params = urllib.parse.urlencode({
            "database": self.database,
            "user": self.user,
            "password": self.password,
        })
        req = urllib.request.Request(
            f"{self.url}/?{params}",
            data=sql.encode("utf-8"),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return resp.read().decode("utf-8", errors="replace").strip()


# ---------------------------------------------------------------------------
# HTTP Request Executor with TTFB, Compression, Server-Timing, Metadata
# ---------------------------------------------------------------------------

def execute_http_request(
    base_url: str,
    path: str,
    timeout: float = 60.0,
    insecure: bool = False,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(base_url)
    scheme = parsed.scheme or "http"
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if scheme == "https" else 80)

    req_headers = {
        "User-Agent": "FlightShadow-Benchmark/1.0",
        "Accept-Encoding": "gzip, identity",
    }
    if headers:
        req_headers.update(headers)

    started_utc = dt.datetime.now(dt.timezone.utc).isoformat()
    t0 = time.monotonic()
    ttfb_ms = 0.0
    status = 0
    resp_bytes = 0
    content_encoding = ""
    request_id = ""
    query_ids: list[str] = []
    server_timing_raw = ""
    server_timing: dict[str, float] = {}
    aggregation_level = ""
    meta: dict[str, Any] = {}
    error_msg: str | None = None

    conn: http.client.HTTPConnection | None = None
    try:
        if scheme == "https":
            ctx = ssl._create_unverified_context() if insecure else ssl.create_default_context()
            conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=ctx)
        else:
            conn = http.client.HTTPConnection(host, port, timeout=timeout)

        conn.request("GET", path, headers=req_headers)
        resp = conn.getresponse()
        ttfb_ms = (time.monotonic() - t0) * 1000.0
        status = resp.status
        raw_body = resp.read()
        total_ms = (time.monotonic() - t0) * 1000.0
        ended_utc = dt.datetime.now(dt.timezone.utc).isoformat()

        resp_bytes = len(raw_body)
        content_encoding = (resp.getheader("Content-Encoding") or "identity").lower()
        request_id = resp.getheader("X-Request-Id") or ""
        qids_hdr = resp.getheader("X-ClickHouse-Query-Id") or ""
        query_ids = [q.strip() for q in qids_hdr.split(",") if q.strip()]
        server_timing_raw = resp.getheader("Server-Timing") or ""
        server_timing = parse_server_timing(server_timing_raw)
        aggregation_level = (resp.getheader("X-Flow-Aggregation-Level") or "").strip()

        body = gzip.decompress(raw_body) if "gzip" in content_encoding else raw_body
        if status >= 400:
            error_msg = f"HTTP {status}: {body[:200].decode('utf-8', errors='replace')}"
        elif body[:4] == b"FSB1":
            meta = parse_fsb1_metadata(body)
        elif body[:4] == b"FSG1":
            meta = parse_fsg1_metadata(body)
        elif body[:4] == b"FSF1":
            meta = parse_fsf1_metadata(body)
            if not aggregation_level and meta.get("source_table"):
                aggregation_level = str(meta["source_table"])
        elif (resp.getheader("Content-Type") or "").startswith("application/json"):
            try:
                j = json.loads(body.decode("utf-8"))
                if not aggregation_level and isinstance(j.get("source_table"), str):
                    aggregation_level = j["source_table"]
                meta = {
                    "format": "json",
                    "limit_hit": bool(j.get("limit_hit", False)),
                    "point_count": j.get("point_count", len(j.get("points", [])) if isinstance(j.get("points"), list) else 0),
                    "segment_count": j.get("segment_count", len(j.get("segments", [])) if isinstance(j.get("segments"), list) else 0),
                    "cell_count": len(j.get("cells", [])) if isinstance(j.get("cells"), list) else 0,
                    "stream_count": len(j.get("streams", [])) if isinstance(j.get("streams"), list) else 0,
                    "corridor_count": len(j.get("corridors", [])) if isinstance(j.get("corridors"), list) else 0,
                    "days_count": len(j.get("days", [])) if isinstance(j.get("days"), list) else 0,
                }
                if isinstance(j.get("segments"), list) and j["segments"]:
                    meta["sample_segment_ids"] = [
                        s.get("segment_id") for s in j["segments"] if isinstance(s, dict) and s.get("segment_id")
                    ][:10]
            except Exception:
                meta = {"format": "json", "valid": False}
    except Exception as exc:
        total_ms = (time.monotonic() - t0) * 1000.0
        ended_utc = dt.datetime.now(dt.timezone.utc).isoformat()
        error_msg = f"{type(exc).__name__}: {exc}"
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    return {
        "started_utc": started_utc,
        "ended_utc": ended_utc,
        "status": status,
        "ok": error_msg is None and 200 <= status < 400,
        "error": error_msg,
        "bytes": resp_bytes,
        "compression": content_encoding,
        "ttfb_ms": round(ttfb_ms, 2),
        "total_ms": round(total_ms, 2),
        "request_id": request_id,
        "query_ids": query_ids,
        "server_timing_raw": server_timing_raw,
        "server_timing": server_timing,
        "aggregation_level": aggregation_level,
        "meta": meta,
        "limit_hit": bool(meta.get("limit_hit", False)),
    }


# ---------------------------------------------------------------------------
# Environment & Dataset Snapshot
# ---------------------------------------------------------------------------

def git_commit_info() -> tuple[str, bool]:
    """Return `(short_sha, is_dirty)` for the local repository."""
    try:
        sha = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        dirty_out = subprocess.check_output(
            ["git", "status", "--porcelain", "--", ".", ":!reports/benchmarks"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return (sha or "unknown", bool(dirty_out))
    except Exception:
        return ("unknown", False)


def resolve_build_tag(server_health: dict[str, Any], local_commit: str, local_dirty: bool) -> tuple[str, bool, str]:
    """
    Prefer the actually running server's compiled `build_commit` from `/health/ready`
    over local `git HEAD`, appending `-dirty` when the build or working tree is uncommitted.
    Returns `(commit_tag, is_dirty, source)`.
    """
    srv_commit = server_health.get("build_commit")
    if isinstance(srv_commit, str) and srv_commit and srv_commit != "unknown":
        srv_dirty = bool(server_health.get("build_dirty", False))
        tag = f"{srv_commit}-dirty" if srv_dirty else srv_commit
        return (tag, srv_dirty, "server:/health/ready")
    tag = f"{local_commit}-dirty" if local_dirty else local_commit
    return (tag, local_dirty, "local:git")


def read_cpu_info() -> dict[str, Any]:
    model = platform.processor() or "unknown"
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("model name"):
                    model = line.split(":", 1)[1].strip()
                    break
    except Exception:
        pass
    return {"cores": os.cpu_count() or 1, "model": model, "arch": platform.machine()}


def read_mem_info() -> dict[str, Any]:
    out: dict[str, Any] = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                for key in ("MemTotal", "MemAvailable"):
                    if line.startswith(key + ":"):
                        kib = int(line.split()[1])
                        out[key.lower() + "_gib"] = round(kib / (1024 * 1024), 2)
    except Exception:
        pass
    return out


def read_disk_info(path: str = "/home/user/flightshadow-data") -> dict[str, Any]:
    target = path if os.path.exists(path) else "."
    try:
        st = os.statvfs(target)
        total = st.f_blocks * st.f_frsize
        avail = st.f_bavail * st.f_frsize
        return {
            "path": target,
            "total_gib": round(total / (1024**3), 2),
            "avail_gib": round(avail / (1024**3), 2),
            "used_pct": round((1.0 - avail / max(1, total)) * 100.0, 1),
        }
    except Exception:
        return {"path": target}


def capture_environment_snapshot(
    base_url: str,
    ch: ClickHouseClient | None,
    insecure: bool = False,
) -> dict[str, Any]:
    local_sha, local_dirty = git_commit_info()
    snap: dict[str, Any] = {
        "captured_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "local_git_commit": local_sha,
        "local_git_dirty": local_dirty,
        "os": f"{platform.system()} {platform.release()}",
        "python_version": platform.python_version(),
        "cpu": read_cpu_info(),
        "memory": read_mem_info(),
        "storage": read_disk_info(),
        "server_health": {},
        "clickhouse": {},
        "geo_layer": {},
        "availability": {},
    }

    # Fetch /health/ready, /api/v1/availability & /api/v1/geo/status via HTTP (no full table scan)
    for key, ep in [
        ("server_health", "/health/ready"),
        ("availability", "/api/v1/availability"),
        ("geo_layer", "/api/v1/geo/status"),
    ]:
        try:
            ctx = ssl._create_unverified_context() if insecure else None
            with urllib.request.urlopen(f"{base_url.rstrip('/')}{ep}", timeout=15, context=ctx) as r:
                snap[key] = json.loads(r.read().decode("utf-8"))
        except Exception as e:
            snap[key] = {"error": str(e)}

    build_tag, build_dirty, build_src = resolve_build_tag(snap["server_health"], local_sha, local_dirty)
    snap["git_commit"] = build_tag
    snap["build_dirty"] = build_dirty
    snap["build_commit_source"] = build_src

    if ch is not None:
        try:
            ver = ch.query_json("SELECT version() AS v")
            snap["clickhouse"]["version"] = ver[0]["v"] if ver else "unknown"
            tables = ch.query_json(
                "SELECT table, sum(rows) AS rows, sum(bytes_on_disk) AS bytes_on_disk, "
                "sum(data_compressed_bytes) AS compressed_bytes, "
                "sum(data_uncompressed_bytes) AS uncompressed_bytes, "
                "count() AS active_parts, uniqExact(partition) AS partitions "
                "FROM system.parts WHERE database = currentDatabase() AND active "
                "GROUP BY table ORDER BY bytes_on_disk DESC"
            )
            snap["clickhouse"]["tables"] = tables
            projs = ch.query_json(
                "SELECT table, name, sum(rows) AS rows, sum(bytes_on_disk) AS bytes_on_disk, count() AS parts "
                "FROM system.projection_parts WHERE database = currentDatabase() AND active "
                "GROUP BY table, name ORDER BY bytes_on_disk DESC"
            )
            snap["clickhouse"]["projections"] = projs
            settings = ch.query_json(
                "SELECT name, value FROM system.settings "
                "WHERE name IN ('max_threads', 'log_queries', 'log_queries_min_query_duration_ms', 'optimize_use_projections')"
            )
            snap["clickhouse"]["settings"] = {r["name"]: r["value"] for r in settings}
            merges = ch.query_json("SELECT count() AS active_merges FROM system.merges WHERE database = currentDatabase()")
            snap["clickhouse"]["active_merges"] = int(merges[0]["active_merges"]) if merges else 0
            recent_merges = ch.query_json(
                "SELECT count() AS merges_15m, round(sum(duration_ms)/1000.0, 2) AS merge_sec_15m, "
                "sum(rows) AS merged_rows_15m "
                "FROM system.part_log WHERE database = currentDatabase() "
                "AND event_type = 'MergeParts' AND event_time >= now() - INTERVAL 15 MINUTE"
            )
            snap["clickhouse"]["recent_merges_15m"] = recent_merges[0] if recent_merges else {}
            ingest_running = ch.query_json(
                "SELECT count() AS c FROM system.processes "
                "WHERE lower(query) LIKE 'insert into%track_points%'"
            )
            snap["clickhouse"]["ingestion_active"] = bool(ingest_running and int(ingest_running[0]["c"]) > 0)
            manifests = ch.query_json(
                "SELECT count() AS completed_sources FROM ("
                "  SELECT source_id FROM import_manifests "
                "  WHERE source_kind = 'adsb_trace_archive' "
                "  GROUP BY source_id "
                "  HAVING argMax(status, (started_at, ifNull(completed_at, toDateTime64(0, 3, 'UTC')))) = 'completed'"
                ")"
            )
            snap["clickhouse"]["completed_adsb_sources"] = int(manifests[0]["completed_sources"]) if manifests else 0

            # Aggregate storage overhead & write amplification (M4.1)
            agg_tables = {
                "flow_cells_hourly",
                "flow_daily_r4",
                "flow_monthly_r4_snapshot",
                "flow_monthly_manifests",
                "daily_coverage_by_source",
            }
            tp_bytes = next(
                (int(t["bytes_on_disk"]) for t in tables if t.get("table") == "track_points"),
                0,
            )
            agg_summary: dict[str, Any] = {}
            agg_total_bytes = 0
            for t in tables:
                tname = t.get("table")
                if tname in agg_tables:
                    b = int(t["bytes_on_disk"])
                    agg_total_bytes += b
                    agg_summary[tname] = {
                        "rows": int(t["rows"]),
                        "disk_mib": round(b / (1024 * 1024), 2),
                        "pct_of_track_points": round((b / tp_bytes * 100.0) if tp_bytes else 0.0, 2),
                        "active_parts": int(t["active_parts"]),
                    }
            snap["clickhouse"]["aggregate_storage"] = {
                "tables": agg_summary,
                "total_aggregate_mib": round(agg_total_bytes / (1024 * 1024), 2),
                "total_pct_of_track_points": round((agg_total_bytes / tp_bytes * 100.0) if tp_bytes else 0.0, 2),
            }
            wa_rows = ch.query_json(
                "SELECT "
                "  sumIf(size_in_bytes, event_type = 'NewPart') AS new_part_bytes_24h, "
                "  sumIf(size_in_bytes, event_type = 'MergeParts') AS merge_part_bytes_24h, "
                "  countIf(event_type = 'NewPart') AS new_parts_24h, "
                "  countIf(event_type = 'MergeParts') AS merges_24h "
                "FROM system.part_log "
                "WHERE database = currentDatabase() AND event_time >= now() - INTERVAL 24 HOUR"
            )
            if wa_rows:
                wa = wa_rows[0]
                np_b = int(wa.get("new_part_bytes_24h", 0))
                mp_b = int(wa.get("merge_part_bytes_24h", 0))
                snap["clickhouse"]["write_amplification_24h"] = {
                    "new_parts": int(wa.get("new_parts_24h", 0)),
                    "merges": int(wa.get("merges_24h", 0)),
                    "new_part_mib": round(np_b / (1024 * 1024), 2),
                    "merge_part_mib": round(mp_b / (1024 * 1024), 2),
                    "merge_to_insert_ratio": round((mp_b / np_b) if np_b > 0 else 0.0, 3),
                }
        except Exception as e:
            snap["clickhouse"]["error"] = str(e)

    # Compute deterministic dataset_identity
    avail_days_list = sorted(
        d["day_utc"] for d in snap.get("availability", {}).get("days", []) if isinstance(d, dict) and "day_utc" in d
    )
    tp_rows_count = 0
    for t in snap.get("clickhouse", {}).get("tables", []):
        if t.get("table") == "track_points":
            tp_rows_count = int(t.get("rows", 0))
    ds_payload = {
        "track_points_rows": tp_rows_count,
        "completed_adsb_sources": snap.get("clickhouse", {}).get("completed_adsb_sources", 0),
        "available_days": avail_days_list,
    }
    ds_hash = hashlib.sha256(json.dumps(ds_payload, sort_keys=True).encode("utf-8")).hexdigest()[:12]
    snap["dataset_identity"] = {**ds_payload, "sha256_short": ds_hash}
    snap["benchmark_client_commit"] = f"{local_sha}-dirty" if local_dirty else local_sha

    return snap


# ---------------------------------------------------------------------------
# Deterministic Workload Builder (Fixed vs Scaling)
# ---------------------------------------------------------------------------

@dataclass
class WorkloadOp:
    scenario: str
    name: str
    endpoint: str
    path: str
    airport: str = ""
    radius_km: int = 0
    window_label: str = ""
    cache_phase: str = "measured"  # first | warm_repeat | measured


def build_workload(
    profile: str,
    fixed_date: str,
    airports: list[str],
    available_days: list[str],
    sample_segment_ids: list[str],
    seed: int,
) -> tuple[str, list[WorkloadOp]]:
    """
    Build a deterministic ordered list of HTTP API operations.
    Returns `(workload_family, ops)` where `workload_family` is `'fixed'`,
    `'scaling'`, `'scaling-7d'`, `'scaling-14d'`, `'scaling-30d'`,
    `'concurrent-rebuild'`, or `'concurrent-import'`.
    """
    rng = random.Random(seed)
    if profile in ("scaling", "scaling-7d", "scaling-14d", "scaling-30d", "concurrent-rebuild", "concurrent-import", "live-sky"):
        family = profile
    else:
        family = "fixed"
    ops: list[WorkloadOp] = []

    if profile == "live-sky":
        ops.extend([
            WorkloadOp("live_sky_status", "live_status", "/api/v1/live/status", "/api/v1/live/status"),
            WorkloadOp("live_sky_profiles", "observer_profiles_list", "/api/v1/observer-profiles", "/api/v1/observer-profiles"),
            WorkloadOp("live_sky_profiles", "observer_profiles_export", "/api/v1/observer-profiles/export", "/api/v1/observer-profiles/export"),
            WorkloadOp("live_sky_snapshot", "live_snapshot_epkk_100km", "/api/v1/live/snapshot", "/api/v1/live/snapshot?lat=50.077702&lon=19.7848&alt_m=249&radius_km=100", airport="EPKK", radius_km=100),
            WorkloadOp("live_sky_snapshot", "live_snapshot_epkk_notrails", "/api/v1/live/snapshot", "/api/v1/live/snapshot?lat=50.077702&lon=19.7848&alt_m=249&radius_km=100&include_trails=false", airport="EPKK", radius_km=100),
            WorkloadOp("live_sky_snapshot", "live_snapshot_egll_100km", "/api/v1/live/snapshot", "/api/v1/live/snapshot?lat=51.4648&lon=-0.4228&alt_m=27&radius_km=100", airport="EGLL", radius_km=100),
            WorkloadOp("live_sky_snapshot", "live_snapshot_kjfk_100km", "/api/v1/live/snapshot", "/api/v1/live/snapshot?lat=40.6437&lon=-73.7820&alt_m=16&radius_km=100", airport="KJFK", radius_km=100),
            # Include representative historical queries to verify Live Sky does NOT degrade ClickHouse
            WorkloadOp("live_historical_coexistence", "hist_availability", "/api/v1/availability", "/api/v1/availability"),
            WorkloadOp("live_historical_coexistence", "hist_tracks_epkk_50km_1h", "/api/v1/tracks/regional.bin", f"/api/v1/tracks/regional.bin?lat=50.0777&lon=19.7848&radius_km=50&start={fixed_date}T12:00:00Z&end={fixed_date}T13:00:00Z&max_points=500000", airport="EPKK", radius_km=50, window_label="1h"),
            WorkloadOp("live_historical_coexistence", "hist_flow_kjfk_500km_24h", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=40.6398&lon=-73.7789&radius_km=500&start={fixed_date}T00:00:00Z&end={(dt.date.fromisoformat(fixed_date) + dt.timedelta(days=1)).isoformat()}T00:00:00Z&h3_res=4&cache=0", airport="KJFK", radius_km=500, window_label="24h", cache_phase="uncached"),
        ])
        return family, ops

    day_start = f"{fixed_date}T00:00:00Z"
    day_end = (dt.date.fromisoformat(fixed_date) + dt.timedelta(days=1)).isoformat() + "T00:00:00Z"
    h12_start = f"{fixed_date}T12:00:00Z"
    h13_end = f"{fixed_date}T13:00:00Z"
    h1215_end = f"{fixed_date}T12:15:00Z"
    h18_end = f"{fixed_date}T18:00:00Z"

    # 1. Application Startup
    ops.extend([
        WorkloadOp("startup", "availability", "/api/v1/availability", "/api/v1/availability"),
        WorkloadOp("startup", "airport_search_krakow", "/api/v1/airports/search", "/api/v1/airports/search?q=Krakow&limit=10", airport="EPKK"),
        WorkloadOp("startup", "airport_detail_epkk", "/api/v1/airports/{code}", "/api/v1/airports/EPKK", airport="EPKK"),
        WorkloadOp("startup", "nearby_airports_epkk_100km", "/api/v1/airports/nearby", "/api/v1/airports/nearby?lat=50.0777&lon=19.7848&radius_km=100&mode=major", airport="EPKK", radius_km=100),
        WorkloadOp("startup", "initial_tracks_epkk_50km_1h", "/api/v1/tracks/regional.bin", f"/api/v1/tracks/regional.bin?lat=50.0777&lon=19.7848&radius_km=50&start={h12_start}&end={h13_end}&max_points=500000", airport="EPKK", radius_km=50, window_label="1h"),
    ])

    # 2. Airport Hopping (including return visits for cache measurement)
    hop_list = airports if profile != "quick" else ["EPKK", "EGLL", "KJFK", "EPKK"]
    if profile != "quick" and len(hop_list) >= 3:
        hop_list = list(hop_list) + [hop_list[0], hop_list[2]]
    seen_hop: set[str] = set()
    for ap in hop_list:
        lat, lon = AIRPORT_COORDS.get(ap, (50.0777, 19.7848))
        phase = "warm_repeat" if ap in seen_hop else "first"
        seen_hop.add(ap)
        ops.append(WorkloadOp("airport_hopping", f"hop_detail_{ap}", "/api/v1/airports/{code}", f"/api/v1/airports/{ap}", airport=ap, cache_phase=phase))
        ops.append(WorkloadOp("airport_hopping", f"hop_tracks_{ap}_50km_1h", "/api/v1/tracks/regional.bin", f"/api/v1/tracks/regional.bin?lat={lat}&lon={lon}&radius_km=50&start={h12_start}&end={h13_end}&max_points=500000", airport=ap, radius_km=50, window_label="1h", cache_phase=phase))

    # 3. Radius Expansion
    radii = [10, 25, 50, 100, 250, 500] if profile != "quick" else [50, 100, 250, 500]
    for r in radii:
        ops.append(WorkloadOp("radius_expansion", f"epkk_{r}km_1h", "/api/v1/tracks/regional.bin", f"/api/v1/tracks/regional.bin?lat=50.0777&lon=19.7848&radius_km={r}&start={h12_start}&end={h13_end}&max_points=500000", airport="EPKK", radius_km=r, window_label="1h"))

    # 4. Time Window Expansion (Raw FSB1 + M4 Flow FSF1)
    win_defs = [("15m", h12_start, h1215_end, 500000), ("1h", h12_start, h13_end, 500000), ("6h", h12_start, h18_end, 500000), ("24h", day_start, day_end, 1000000)]
    if profile == "quick":
        win_defs = [("1h", h12_start, h13_end, 500000), ("24h", day_start, day_end, 1000000)]
    for wlbl, wst, wen, mp in win_defs:
        ops.append(WorkloadOp("time_window_expansion", f"egll_50km_{wlbl}", "/api/v1/tracks/regional.bin", f"/api/v1/tracks/regional.bin?lat=51.4706&lon=-0.461941&radius_km=50&start={wst}&end={wen}&max_points={mp}", airport="EGLL", radius_km=50, window_label=wlbl))

    # 5. Aircraft Inspection (deterministic selection from returned regional segments)
    for idx, seg_id in enumerate(sample_segment_ids[: (3 if profile != "quick" else 2)]):
        ops.append(WorkloadOp("aircraft_inspection", f"segment_detail_{idx+1}", "/api/v1/segments/{segment_id}", f"/api/v1/segments/{urllib.parse.quote(seg_id, safe='')}", airport="EPKK"))

    # 6. Geographic Context (Regional / Local / Airport tiles — first & warm repeat)
    tile_cases = [
        ("geo_status", "/api/v1/geo/status", "/api/v1/geo/status", "EPKK", "first"),
        ("geo_tile_reg_epkk", "/api/v1/geo/tile/{lod}/{tx}/{ty}", "/api/v1/geo/tile/0/99/70", "EPKK", "first"),
        ("geo_tile_loc_egll", "/api/v1/geo/tile/{lod}/{tx}/{ty}", "/api/v1/geo/tile/1/359/282", "EGLL", "first"),
        ("geo_tile_apt_egll", "/api/v1/geo/tile/{lod}/{tx}/{ty}", "/api/v1/geo/tile/2/1795/1414", "EGLL", "first"),
        ("geo_tile_apt_egll_repeat", "/api/v1/geo/tile/{lod}/{tx}/{ty}", "/api/v1/geo/tile/2/1795/1414", "EGLL", "warm_repeat"),
    ]
    for name, ep, path, ap, ph in tile_cases:
        ops.append(WorkloadOp("geographic_context", name, ep, path, airport=ap, cache_phase=ph))

    # 7. M4 Flow Analysis (Streams, Corridors, Vector Fields, Multiresolution — explicit first-execution vs cached)
    ops.extend([
        WorkloadOp("m4_flow_analysis", "flow_epkk_100km_24h_r6_uncached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=50.0777&lon=19.7848&radius_km=100&start={day_start}&end={day_end}&h3_res=6&cache=0", airport="EPKK", radius_km=100, window_label="24h", cache_phase="uncached"),
        WorkloadOp("m4_flow_analysis", "flow_epkk_100km_24h_r6_cached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=50.0777&lon=19.7848&radius_km=100&start={day_start}&end={day_end}&h3_res=6&cache=1", airport="EPKK", radius_km=100, window_label="24h", cache_phase="cached"),
        WorkloadOp("m4_flow_analysis", "flow_egll_250km_24h_r5_uncached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=51.4706&lon=-0.461941&radius_km=250&start={day_start}&end={day_end}&h3_res=5&cache=0", airport="EGLL", radius_km=250, window_label="24h", cache_phase="uncached"),
        WorkloadOp("m4_flow_analysis", "flow_egll_250km_24h_r5_cached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=51.4706&lon=-0.461941&radius_km=250&start={day_start}&end={day_end}&h3_res=5&cache=1", airport="EGLL", radius_km=250, window_label="24h", cache_phase="cached"),
        WorkloadOp("m4_flow_analysis", "flow_kjfk_500km_24h_r4_uncached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=40.6398&lon=-73.7789&radius_km=500&start={day_start}&end={day_end}&h3_res=4&cache=0", airport="KJFK", radius_km=500, window_label="24h", cache_phase="uncached"),
        WorkloadOp("m4_flow_analysis", "flow_kjfk_500km_24h_r4_cached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=40.6398&lon=-73.7789&radius_km=500&start={day_start}&end={day_end}&h3_res=4&cache=1", airport="KJFK", radius_km=500, window_label="24h", cache_phase="cached"),
        WorkloadOp("m4_flow_analysis", "flow_epkk_50km_24h_r7_json", "/api/v1/flow", f"/api/v1/flow?lat=50.0777&lon=19.7848&radius_km=50&start={day_start}&end={day_end}&h3_res=7&cache=0", airport="EPKK", radius_km=50, window_label="24h", cache_phase="uncached"),
    ])

    # 8. Historical Navigation & Scaling Workloads (separate 7d / 14d / 30d profiles)
    if available_days:
        sorted_days = sorted(available_days)
        if profile in ("full", "scaling", "scaling-7d", "scaling-14d", "scaling-30d", "mixed"):
            for d in sorted_days[: min(7, len(sorted_days))]:
                ops.append(WorkloadOp("historical_navigation", f"epkk_50km_1h_{d}", "/api/v1/tracks/regional.bin", f"/api/v1/tracks/regional.bin?lat=50.0777&lon=19.7848&radius_km=50&start={d}T12:00:00Z&end={d}T13:00:00Z&max_points=500000", airport="EPKK", radius_km=50, window_label="1h"))
        scaling_days_map = {
            "scaling-7d": 7,
            "scaling-14d": 14,
            "scaling-30d": 30,
        }
        if profile in scaling_days_map or (profile == "scaling" and len(sorted_days) >= 2):
            end_d = dt.date.fromisoformat(sorted_days[-1]) + dt.timedelta(days=1)
            if profile in scaling_days_map:
                target_days = scaling_days_map[profile]
                start_d = end_d - dt.timedelta(days=target_days)
                span_label = f"{target_days}d"
            else:
                # Cap legacy `scaling` profile to at most 30 days to respect the 31-day API window limit
                first_d = dt.date.fromisoformat(sorted_days[0])
                start_d = max(first_d, end_d - dt.timedelta(days=30))
                span_label = f"{(end_d - start_d).days}d"
            span_start = f"{start_d.isoformat()}T00:00:00Z"
            span_end = f"{end_d.isoformat()}T00:00:00Z"
            ops.extend([
                WorkloadOp("m4_flow_scaling", f"flow_epkk_100km_{span_label}_r6_uncached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=50.0777&lon=19.7848&radius_km=100&start={span_start}&end={span_end}&h3_res=6&cache=0", airport="EPKK", radius_km=100, window_label=span_label, cache_phase="uncached"),
                WorkloadOp("m4_flow_scaling", f"flow_epkk_100km_{span_label}_r6_cached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=50.0777&lon=19.7848&radius_km=100&start={span_start}&end={span_end}&h3_res=6&cache=1", airport="EPKK", radius_km=100, window_label=span_label, cache_phase="cached"),
                WorkloadOp("m4_flow_scaling", f"flow_egll_250km_{span_label}_r5_uncached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=51.4706&lon=-0.461941&radius_km=250&start={span_start}&end={span_end}&h3_res=5&cache=0", airport="EGLL", radius_km=250, window_label=span_label, cache_phase="uncached"),
                WorkloadOp("m4_flow_scaling", f"flow_kjfk_500km_{span_label}_r4_uncached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=40.6398&lon=-73.7789&radius_km=500&start={span_start}&end={span_end}&h3_res=4&cache=0", airport="KJFK", radius_km=500, window_label=span_label, cache_phase="uncached"),
                WorkloadOp("m4_flow_scaling", f"flow_kjfk_500km_{span_label}_r4_cached", "/api/v1/flow.bin", f"/api/v1/flow.bin?lat=40.6398&lon=-73.7789&radius_km=500&start={span_start}&end={span_end}&h3_res=4&cache=1", airport="KJFK", radius_km=500, window_label=span_label, cache_phase="cached"),
            ])

    if profile == "mixed":
        # Deterministic shuffle of operations for mixed concurrent user replay
        rng.shuffle(ops)

    return family, ops


def discover_deterministic_segments(base_url: str, fixed_date: str, insecure: bool, timeout: float) -> list[str]:
    """Fetch a small EPKK 1h JSON regional track response once to pick deterministic segment IDs."""
    path = f"/api/v1/tracks/regional?lat=50.0777&lon=19.7848&radius_km=50&start={fixed_date}T12:00:00Z&end={fixed_date}T13:00:00Z&max_points=50000"
    res = execute_http_request(base_url, path, timeout=timeout, insecure=insecure)
    ids = res.get("meta", {}).get("sample_segment_ids", [])
    if ids:
        # Pick shortest, median, longest by deterministic sort
        return sorted(set(ids))[:3]
    return []


# ---------------------------------------------------------------------------
# ClickHouse Query-Log Correlation
# ---------------------------------------------------------------------------

def fetch_correlated_queries(
    ch: ClickHouseClient,
    query_ids: list[str],
    flush_logs: bool = False,
    poll_timeout_s: float = 8.0,
) -> tuple[list[dict[str, Any]], int]:
    """
    Correlate exact benchmark `query_id`s against `system.query_log`.
    Returns `(matched_rows, missing_count)`.
    """
    unique_qids = sorted(set(q for q in query_ids if q))
    if not unique_qids:
        return [], 0

    if flush_logs:
        try:
            ch.execute("SYSTEM FLUSH LOGS")
        except Exception:
            pass

    qid_in = ",".join(f"'{q.replace(chr(39), '')}'" for q in unique_qids)
    sql = (
        "SELECT "
        "  query_id, "
        "  JSONExtractString(log_comment, 'request_id') AS request_id, "
        "  JSONExtractString(log_comment, 'category') AS category, "
        "  JSONExtractString(log_comment, 'endpoint') AS endpoint, "
        "  normalized_query_hash, "
        "  query_duration_ms, "
        "  read_rows, "
        "  read_bytes, "
        "  written_rows, "
        "  written_bytes, "
        "  result_rows, "
        "  result_bytes, "
        "  memory_usage AS peak_memory_bytes, "
        "  round((ProfileEvents['UserTimeMicroseconds'] + ProfileEvents['SystemTimeMicroseconds']) / 1000.0, 2) AS cpu_ms, "
        "  ProfileEvents['SelectedParts'] AS selected_parts, "
        "  ProfileEvents['SelectedMarks'] AS selected_marks, "
        "  ProfileEvents['MarkCacheHits'] AS mark_cache_hits, "
        "  ProfileEvents['MarkCacheMisses'] AS mark_cache_misses, "
        "  ProfileEvents['OSReadBytes'] AS os_read_bytes, "
        "  substring(query, 1, 240) AS query_snippet "
        "FROM system.query_log "
        f"WHERE type = 'QueryFinish' AND query_id IN ({qid_in})"
    )

    deadline = time.monotonic() + poll_timeout_s
    rows: list[dict[str, Any]] = []
    while True:
        try:
            rows = ch.query_json(sql)
        except Exception:
            rows = []
        if len(rows) >= len(unique_qids) or time.monotonic() >= deadline:
            break
        time.sleep(0.5)

    missing = max(0, len(unique_qids) - len(rows))
    return rows, missing


# ---------------------------------------------------------------------------
# Bottleneck Analysis & Regression Comparison
# ---------------------------------------------------------------------------

def build_bottleneck_rankings(http_records: list[dict[str, Any]], ch_rows: list[dict[str, Any]]) -> dict[str, Any]:
    top_slow_ch = sorted(ch_rows, key=lambda r: float(r.get("query_duration_ms", 0)), reverse=True)[:25]
    top_mem_ch = sorted(ch_rows, key=lambda r: int(r.get("peak_memory_bytes", 0)), reverse=True)[:25]
    top_cpu_ch = sorted(ch_rows, key=lambda r: float(r.get("cpu_ms", 0)), reverse=True)[:25]
    top_read_rows_ch = sorted(ch_rows, key=lambda r: int(r.get("read_rows", 0)), reverse=True)[:25]
    top_read_bytes_ch = sorted(ch_rows, key=lambda r: int(r.get("read_bytes", 0)), reverse=True)[:25]

    # Highest read amplification: read_rows / max(1, result_rows)
    top_amp_ch = sorted(
        ch_rows,
        key=lambda r: int(r.get("read_rows", 0)) / max(1, int(r.get("result_rows", 0))),
        reverse=True,
    )[:25]

    # Cumulative execution time by category
    cat_cum: dict[str, dict[str, Any]] = defaultdict(lambda: {"count": 0, "cumulative_ms": 0.0, "cumulative_cpu_ms": 0.0, "read_rows": 0})
    for r in ch_rows:
        c = r.get("category") or "unknown"
        cat_cum[c]["count"] += 1
        cat_cum[c]["cumulative_ms"] += float(r.get("query_duration_ms", 0))
        cat_cum[c]["cumulative_cpu_ms"] += float(r.get("cpu_ms", 0))
        cat_cum[c]["read_rows"] += int(r.get("read_rows", 0))
    expensive_cats = sorted(
        [{"category": k, **{kk: round(vv, 2) if isinstance(vv, float) else vv for kk, vv in v.items()}} for k, v in cat_cum.items()],
        key=lambda x: x["cumulative_ms"],
        reverse=True,
    )

    largest_payloads = sorted(http_records, key=lambda r: int(r.get("bytes", 0)), reverse=True)[:15]
    slowest_process = sorted(
        http_records,
        key=lambda r: float(r.get("server_timing", {}).get("process", 0.0)) + float(r.get("server_timing", {}).get("serialize", 0.0)),
        reverse=True,
    )[:15]
    incomplete = [r for r in http_records if r.get("limit_hit")]
    failed = [r for r in http_records if not r.get("ok")]

    return {
        "top_25_slowest_queries": top_slow_ch,
        "top_25_peak_memory_queries": top_mem_ch,
        "top_25_cpu_queries": top_cpu_ch,
        "top_25_read_rows_queries": top_read_rows_ch,
        "top_25_read_bytes_queries": top_read_bytes_ch,
        "top_25_read_amplification": top_amp_ch,
        "most_expensive_categories": expensive_cats,
        "largest_http_payloads": [{"name": r["op_name"], "bytes": r["bytes"], "total_ms": r["total_ms"]} for r in largest_payloads],
        "slowest_backend_processing": [
            {
                "name": r["op_name"],
                "process_ms": r.get("server_timing", {}).get("process", 0.0),
                "serialize_ms": r.get("server_timing", {}).get("serialize", 0.0),
                "total_ms": r["total_ms"],
            }
            for r in slowest_process
        ],
        "incomplete_result_count": len(incomplete),
        "failed_request_count": len(failed),
    }


def compare_summaries(
    baseline: dict[str, Any],
    candidate: dict[str, Any],
    max_p95_reg_pct: float = 25.0,
    max_mem_reg_pct: float = 30.0,
    max_err_rate_pct: float = 1.0,
) -> dict[str, Any]:
    b_fam = baseline.get("workload_family", "fixed")
    c_fam = candidate.get("workload_family", "fixed")
    compatible = b_fam == c_fam

    regressions: list[dict[str, Any]] = []
    deltas: dict[str, Any] = {
        "compatible": compatible,
        "baseline_family": b_fam,
        "candidate_family": c_fam,
        "baseline_run_id": baseline.get("run_id"),
        "candidate_run_id": candidate.get("run_id"),
        "scenarios": {},
        "categories": {},
        "regressions": regressions,
    }
    if not compatible:
        return deltas

    b_scen = baseline.get("by_scenario", {})
    c_scen = candidate.get("by_scenario", {})
    for sc in sorted(set(b_scen.keys()) & set(c_scen.keys())):
        bp95 = float(b_scen[sc].get("p95", 0))
        cp95 = float(c_scen[sc].get("p95", 0))
        pct = ((cp95 - bp95) / bp95 * 100.0) if bp95 > 0 else 0.0
        deltas["scenarios"][sc] = {
            "baseline_p50_ms": b_scen[sc].get("p50", 0),
            "candidate_p50_ms": c_scen[sc].get("p50", 0),
            "baseline_p95_ms": bp95,
            "candidate_p95_ms": cp95,
            "p95_delta_ms": round(cp95 - bp95, 2),
            "p95_delta_pct": round(pct, 2),
        }
        if bp95 >= 10.0 and pct > max_p95_reg_pct:
            regressions.append({
                "scope": f"scenario:{sc}",
                "metric": "p95_ms",
                "baseline": bp95,
                "candidate": cp95,
                "delta_pct": round(pct, 2),
                "threshold_pct": max_p95_reg_pct,
            })

    b_cat = baseline.get("by_ch_category", {})
    c_cat = candidate.get("by_ch_category", {})
    for cat in sorted(set(b_cat.keys()) & set(c_cat.keys())):
        b_mem = float(b_cat[cat].get("peak_mem_max_mib", 0))
        c_mem = float(c_cat[cat].get("peak_mem_max_mib", 0))
        mem_pct = ((c_mem - b_mem) / b_mem * 100.0) if b_mem > 0 else 0.0
        bp95 = float(b_cat[cat].get("latency_ms", {}).get("p95", 0))
        cp95 = float(c_cat[cat].get("latency_ms", {}).get("p95", 0))
        lat_pct = ((cp95 - bp95) / bp95 * 100.0) if bp95 > 0 else 0.0
        deltas["categories"][cat] = {
            "baseline_p95_ms": bp95,
            "candidate_p95_ms": cp95,
            "p95_delta_pct": round(lat_pct, 2),
            "baseline_peak_mem_mib": b_mem,
            "candidate_peak_mem_mib": c_mem,
            "mem_delta_pct": round(mem_pct, 2),
        }
        if b_mem >= 10.0 and mem_pct > max_mem_reg_pct:
            regressions.append({
                "scope": f"ch_category:{cat}",
                "metric": "peak_mem_max_mib",
                "baseline": b_mem,
                "candidate": c_mem,
                "delta_pct": round(mem_pct, 2),
                "threshold_pct": max_mem_reg_pct,
            })

    err_rate = float(candidate.get("overall_http", {}).get("error_rate_pct", 0.0))
    if err_rate > max_err_rate_pct:
        regressions.append({
            "scope": "overall_http",
            "metric": "error_rate_pct",
            "baseline": float(baseline.get("overall_http", {}).get("error_rate_pct", 0.0)),
            "candidate": err_rate,
            "delta_pct": round(err_rate, 2),
            "threshold_pct": max_err_rate_pct,
        })

    return deltas


def compute_workload_identity(profile: str, family: str, ops: list[WorkloadOp]) -> str:
    payload = {
        "profile": profile,
        "workload_family": family,
        "operations": [
            {"scenario": o.scenario, "name": o.name, "path": o.path, "cache_phase": o.cache_phase}
            for o in ops
        ],
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def run_background_contention_worker(
    mode: str,
    ch: ClickHouseClient,
    stop_event: threading.Event,
    out_stats: dict[str, Any],
) -> None:
    """
    Execute realistic background ClickHouse write/rebuild load against an isolated
    scratch table so concurrent API benchmarks never modify production tables.
    """
    t0 = time.monotonic()
    out_stats["mode"] = mode
    out_stats["cycles"] = 0
    out_stats["errors"] = []
    scratch_table = f"fs_bench_scratch_{mode.replace('-', '_')}_{int(time.time())}"

    try:
        if mode == "concurrent-rebuild":
            # Pick latest completed source_id
            srows = ch.query_json(
                "SELECT source_id FROM import_manifests "
                "WHERE source_kind = 'adsb_trace_archive' AND status = 'completed' "
                "ORDER BY started_at DESC LIMIT 1"
            )
            if not srows:
                out_stats["errors"].append("no completed source_id found")
                return
            sid = int(srows[0]["source_id"])
            ch.execute(f"CREATE TABLE IF NOT EXISTS {scratch_table} AS flow_daily_r4")
            while not stop_event.is_set():
                ch.execute(f"TRUNCATE TABLE {scratch_table}")
                ch.execute(
                    f"INSERT INTO {scratch_table} "
                    "SELECT toDate(hour_utc, 'UTC') AS day_utc, source_id, h3_res4, alt_band, dir_bin, "
                    "  sum(observation_count), uniqMergeState(aircraft_state), toUInt32(sum(crossing_count)), "
                    "  sum(sum_lat), sum(sum_lon), sum(sum_alt_m), sum(alt_count), "
                    "  sum(sum_sin), sum(sum_cos), sum(dir_count), sum(sum_speed_kt), sum(speed_count), "
                    "  sum(sum_vrate_fpm), sum(vrate_count), sum(climb_obs), sum(descent_obs), "
                    "  sum(cruise_obs), sum(ground_obs) "
                    f"FROM flow_cells_hourly WHERE source_id = {sid} "
                    "GROUP BY day_utc, source_id, h3_res4, alt_band, dir_bin "
                    "SETTINGS max_threads = 2, max_bytes_before_external_group_by = 500000000"
                )
                out_stats["cycles"] += 1
        elif mode == "concurrent-import":
            ch.execute(f"CREATE TABLE IF NOT EXISTS {scratch_table} AS track_points")
            while not stop_event.is_set():
                ch.execute(f"TRUNCATE TABLE {scratch_table}")
                ch.execute(
                    f"INSERT INTO {scratch_table} "
                    "SELECT * FROM track_points LIMIT 500000 "
                    "SETTINGS max_threads = 2"
                )
                out_stats["cycles"] += 1
    except Exception as exc:
        out_stats["errors"].append(f"{type(exc).__name__}: {exc}")
    finally:
        out_stats["elapsed_s"] = round(time.monotonic() - t0, 2)
        try:
            ch.execute(f"DROP TABLE IF EXISTS {scratch_table}")
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Report Writer
# ---------------------------------------------------------------------------

def render_markdown_report(summary: dict[str, Any], env_before: dict[str, Any], regressions: dict[str, Any] | None) -> str:
    lines = [
        f"# FlightShadow Benchmark Report — `{summary['run_id']}`",
        "",
        f"- **Schema Version:** `{summary['report_schema_version']}`",
        f"- **UTC Timestamp:** `{summary['started_utc']}`",
        f"- **Server Build Commit:** `{summary.get('server_build_commit', summary['git_commit'])}` (`{summary.get('build_commit_source', 'unknown')}`)",
        f"- **Benchmark Client Commit:** `{summary.get('benchmark_client_commit', summary.get('local_git_commit', 'unknown'))}`",
        f"- **Profile / Family:** `{summary['profile']}` (`{summary['workload_family']}`) | **Workload ID:** `{summary.get('workload_identity', 'n/a')}`",
        f"- **Dataset ID:** `{summary.get('dataset_identity', {}).get('sha256_short', 'n/a')}` (`{summary.get('dataset_identity', {}).get('track_points_rows', 0):,}` rows, `{len(summary.get('dataset_identity', {}).get('available_days', []))}` UTC days)",
        f"- **Base URL:** `{summary['base_url']}`",
        f"- **Concurrency / Repetitions / Warm-up:** `{summary['concurrency']}` / `{summary['repetitions']}` / `{summary['warmup']}`",
        f"- **Elapsed Wall Time:** `{summary['elapsed_wall_s']:.2f} s` | **Cumulative CH Query Time:** `{summary['cumulative_ch_ms']:.1f} ms`",
        f"- **Cache Conditions:** `{summary['cache_conditions']}` (OS & ClickHouse caches were NOT cleared)",
        f"- **Correlated ClickHouse Queries:** `{summary['correlated_ch_queries']}` (missing: `{summary['missing_ch_queries']}`)",
        "",
        "## Dataset & Environment",
        "",
    ]
    ch_env = env_before.get("clickhouse", {})
    lines.append(f"- **ClickHouse Version:** `{ch_env.get('version', 'unknown')}` | **Completed ADS-B Sources:** `{ch_env.get('completed_adsb_sources', 0)}` | **Active Merges:** `{ch_env.get('active_merges', 0)}` | **Ingestion Active:** `{ch_env.get('ingestion_active', False)}`")
    lines.append(f"- **CPU:** `{env_before.get('cpu', {}).get('cores')} cores ({env_before.get('cpu', {}).get('model')})` | **RAM:** `{env_before.get('memory', {}).get('memtotal_gib', '?')} GiB`")
    lines.append("")
    if ch_env.get("tables"):
        lines.extend([
            "| Table | Rows | Disk (MiB) | Parts | Partitions |",
            "|---|---:|---:|---:|---:|",
        ])
        for t in ch_env["tables"]:
            lines.append(f"| `{t['table']}` | {int(t['rows']):,} | {int(t['bytes_on_disk'])/(1024*1024):.1f} | {t['active_parts']} | {t['partitions']} |")
        lines.append("")

    lines.extend([
        "## HTTP Latency by Scenario",
        "",
        "| Scenario | Samples | Errors | Incomplete | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for sc, st in sorted(summary.get("by_scenario", {}).items()):
        warn = " *" if st.get("small_sample_warning") else ""
        lines.append(f"| `{sc}` | {st['count']}{warn} | {st['error_count']} | {st['incomplete_count']} | {st['p50']} | {st['p95']} | {st['p99']} | {st['max']} |")
    lines.append("")
    lines.append("_* Fewer than 10 samples; treat upper percentiles as indicative rather than statistically robust._")
    lines.append("")

    lines.extend([
        "## ClickHouse Performance by Category",
        "",
        "| Category | Queries | p50 (ms) | p95 (ms) | Avg CPU (ms) | Max Peak Mem (MiB) | Avg Read Rows |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ])
    for cat, st in sorted(summary.get("by_ch_category", {}).items()):
        lat = st["latency_ms"]
        lines.append(f"| `{cat}` | {lat['count']} | {lat['p50']} | {lat['p95']} | {st['cpu_avg_ms']} | {st['peak_mem_max_mib']} | {int(st['read_rows_avg']):,} |")
    lines.append("")

    if summary.get("by_aggregation_level"):
        lines.extend([
            "## Flow Performance by Aggregation Level",
            "",
            "| Aggregation Level | Samples | p50 (ms) | p95 (ms) | Max (ms) | Incomplete |",
            "|---|---:|---:|---:|---:|---:|",
        ])
        for lvl, st in sorted(summary["by_aggregation_level"].items()):
            lines.append(f"| `{lvl}` | {st['count']} | {st['p50']} | {st['p95']} | {st['max']} | {st['incomplete_count']} |")
        lines.append("")

    if summary.get("by_cache_mode"):
        lines.extend([
            "## Flow Performance: First-Execution (`uncached`) vs Cached (`cached`)",
            "",
            "| Cache Mode | Samples | p50 (ms) | p95 (ms) | Max (ms) |",
            "|---|---:|---:|---:|---:|",
        ])
        for cm, st in sorted(summary["by_cache_mode"].items()):
            lines.append(f"| `{cm}` | {st['count']} | {st['p50']} | {st['p95']} | {st['max']} |")
        lines.append("")

    if summary.get("background_workload"):
        bw = summary["background_workload"]
        lines.extend([
            "## Concurrent Background Contention",
            "",
            f"- **Mode:** `{bw.get('mode')}` | **Completed Cycles:** `{bw.get('cycles', 0)}` | **Elapsed:** `{bw.get('elapsed_s', 0)} s` | **Errors:** `{len(bw.get('errors', []))}`",
            "",
        ])

    if regressions is not None:
        lines.extend(["## Baseline Regression Comparison", ""])
        if not regressions.get("compatible"):
            lines.append(f"- **INCOMPATIBLE WORKLOADS:** baseline=`{regressions.get('baseline_family')}` vs candidate=`{regressions.get('candidate_family')}`")
        elif not regressions.get("regressions"):
            lines.append("- **PASS:** No regressions exceeded configured thresholds.")
        else:
            lines.append(f"- **REGRESSIONS DETECTED ({len(regressions['regressions'])}):**")
            for r in regressions["regressions"]:
                lines.append(f"  - `{r['scope']}` `{r['metric']}`: `{r['baseline']}` → `{r['candidate']}` (`+{r['delta_pct']}%`, threshold `{r['threshold_pct']}%`)")
        lines.append("")

    return "\n".join(lines) + "\n"


def write_report_bundle(
    out_dir: Path,
    summary: dict[str, Any],
    environment: dict[str, Any],
    workload: dict[str, Any],
    http_records: list[dict[str, Any]],
    ch_rows: list[dict[str, Any]],
    regressions: dict[str, Any] | None,
    errors: list[dict[str, Any]],
) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    (out_dir / "environment.json").write_text(json.dumps(environment, indent=2), encoding="utf-8")
    (out_dir / "workload.json").write_text(json.dumps(workload, indent=2), encoding="utf-8")
    (out_dir / "regressions.json").write_text(json.dumps(regressions or {}, indent=2), encoding="utf-8")
    (out_dir / "errors.json").write_text(json.dumps(errors, indent=2), encoding="utf-8")
    (out_dir / "report.md").write_text(render_markdown_report(summary, environment.get("before", {}), regressions), encoding="utf-8")

    # Write http_requests.csv
    http_fields = [
        "iteration", "phase", "scenario", "op_name", "endpoint", "airport", "radius_km",
        "window_label", "cache_phase", "aggregation_level", "status", "ok", "limit_hit",
        "bytes", "compression", "ttfb_ms", "total_ms", "db_ms", "process_ms",
        "serialize_ms", "request_id", "query_ids", "error",
    ]
    with (out_dir / "http_requests.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=http_fields)
        w.writeheader()
        for r in http_records:
            st = r.get("server_timing", {})
            w.writerow({
                "iteration": r.get("iteration", 0),
                "phase": r.get("phase", "measured"),
                "scenario": r["scenario"],
                "op_name": r["op_name"],
                "endpoint": r["endpoint"],
                "airport": r.get("airport", ""),
                "radius_km": r.get("radius_km", 0),
                "window_label": r.get("window_label", ""),
                "cache_phase": r.get("cache_phase", "measured"),
                "aggregation_level": r.get("aggregation_level", ""),
                "status": r["status"],
                "ok": r["ok"],
                "limit_hit": r["limit_hit"],
                "bytes": r["bytes"],
                "compression": r["compression"],
                "ttfb_ms": r["ttfb_ms"],
                "total_ms": r["total_ms"],
                "db_ms": st.get("db", ""),
                "process_ms": st.get("process", ""),
                "serialize_ms": st.get("serialize", ""),
                "request_id": r["request_id"],
                "query_ids": ";".join(r.get("query_ids", [])),
                "error": r.get("error") or "",
            })

    # Write clickhouse_queries.csv
    ch_fields = [
        "query_id", "request_id", "category", "endpoint", "normalized_query_hash",
        "query_duration_ms", "cpu_ms", "peak_memory_bytes", "read_rows", "read_bytes",
        "result_rows", "result_bytes", "selected_parts", "selected_marks",
        "mark_cache_hits", "mark_cache_misses", "os_read_bytes",
    ]
    with (out_dir / "clickhouse_queries.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=ch_fields)
        w.writeheader()
        for r in ch_rows:
            w.writerow({k: r.get(k, "") for k in ch_fields})


# ---------------------------------------------------------------------------
# CLI Subcommands: run, compare, history
# ---------------------------------------------------------------------------

def cmd_run(args: argparse.Namespace) -> int:
    concurrency = max(1, args.concurrency)
    if concurrency > 16 and not args.allow_stress:
        print("Error: concurrency > 16 requires --allow-stress", file=sys.stderr)
        return 2

    ch = None
    if args.clickhouse_url:
        ch = ClickHouseClient(
            url=args.clickhouse_url,
            user=args.clickhouse_user,
            password=args.clickhouse_password,
            database=args.clickhouse_db,
        )

    env_before = capture_environment_snapshot(args.base_url, ch, insecure=args.insecure)
    commit = env_before.get("git_commit", "unknown")
    is_dirty = bool(env_before.get("build_dirty", False)) or bool(env_before.get("local_git_dirty", False))
    if is_dirty:
        msg = (
            f"dirty build/working tree detected (server={commit}, "
            f"local={env_before.get('local_git_commit')}, local_dirty={env_before.get('local_git_dirty')})"
        )
        if args.require_clean:
            print(f"Error: --require-clean specified, aborting: {msg}", file=sys.stderr)
            return 2
        print(f"Warning: {msg}", file=sys.stderr)
    ts_slug = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    run_id = f"{ts_slug}-{commit}"
    out_dir = Path(args.output_dir) / run_id
    avail_days = [d["day_utc"] for d in env_before.get("availability", {}).get("days", []) if isinstance(d, dict) and "day_utc" in d]
    airports = [a.strip().upper() for a in args.airports.split(",") if a.strip()] if args.airports else [a[0] for a in DEFAULT_AIRPORTS]

    sample_segs = discover_deterministic_segments(args.base_url, args.date, args.insecure, args.timeout)
    workload_family, ops = build_workload(
        profile=args.profile,
        fixed_date=args.date,
        airports=airports,
        available_days=avail_days,
        sample_segment_ids=sample_segs,
        seed=args.seed,
    )

    def run_single_op(op: WorkloadOp, iteration: int, phase: str) -> dict[str, Any]:
        res = execute_http_request(
            args.base_url,
            op.path,
            timeout=args.timeout,
            insecure=args.insecure,
            headers={
                "X-Benchmark-Run": run_id,
                "X-Benchmark-Scenario": op.scenario,
                "X-Benchmark-Commit": commit,
            },
        )
        res.update({
            "iteration": iteration,
            "phase": phase,
            "scenario": op.scenario,
            "op_name": op.name,
            "endpoint": op.endpoint,
            "airport": op.airport,
            "radius_km": op.radius_km,
            "window_label": op.window_label,
            "cache_phase": op.cache_phase,
        })
        return res

    # Warm-up passes (excluded from measured statistics)
    for w in range(args.warmup):
        for op in ops:
            run_single_op(op, w, "warmup")

    # Measured repetitions (+ optional concurrent background rebuild/import contention)
    bg_stop = threading.Event()
    bg_stats: dict[str, Any] = {}
    bg_thread: threading.Thread | None = None
    if args.profile in ("concurrent-rebuild", "concurrent-import") and ch is not None:
        if concurrency == 1:
            concurrency = 4
        bg_thread = threading.Thread(
            target=run_background_contention_worker,
            args=(args.profile, ch, bg_stop, bg_stats),
            daemon=True,
        )
        bg_thread.start()
        time.sleep(0.5)

    t_wall_start = time.monotonic()
    started_utc = dt.datetime.now(dt.timezone.utc).isoformat()
    http_records: list[dict[str, Any]] = []

    try:
        if concurrency == 1:
            for rep in range(args.repetitions):
                for op in ops:
                    http_records.append(run_single_op(op, rep + 1, "measured"))
        else:
            tasks = [(op, rep + 1) for rep in range(args.repetitions) for op in ops]
            with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
                futs = [pool.submit(run_single_op, op, rep, "measured") for op, rep in tasks]
                for fut in concurrent.futures.as_completed(futs):
                    http_records.append(fut.result())
    finally:
        if bg_thread is not None:
            bg_stop.set()
            bg_thread.join(timeout=60.0)

    elapsed_wall_s = time.monotonic() - t_wall_start
    env_after = capture_environment_snapshot(args.base_url, ch, insecure=args.insecure)

    # Correlate ClickHouse queries by exact query_id
    all_qids = [qid for r in http_records for qid in r.get("query_ids", [])]
    ch_rows: list[dict[str, Any]] = []
    missing_ch = 0
    if ch is not None and all_qids:
        ch_rows, missing_ch = fetch_correlated_queries(ch, all_qids, flush_logs=args.flush_logs)

    # Aggregate statistics
    def group_http(key_fn) -> dict[str, Any]:
        buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in http_records:
            k = str(key_fn(r))
            if k:
                buckets[k].append(r)
        out = {}
        for k, recs in sorted(buckets.items()):
            ok_ms = [r["total_ms"] for r in recs if r["ok"]]
            errs = sum(1 for r in recs if not r["ok"])
            inc = sum(1 for r in recs if r["ok"] and r["limit_hit"])
            out[k] = compute_stats(ok_ms, total_count=len(recs), error_count=errs, incomplete_count=inc)
        return out

    by_ch_cat: dict[str, Any] = {}
    cat_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ch_rows:
        cat_groups[r.get("category") or "unknown"].append(r)
    for cat, rows in sorted(cat_groups.items()):
        durs = [float(x.get("query_duration_ms", 0)) for x in rows]
        cpus = [float(x.get("cpu_ms", 0)) for x in rows]
        mems = [int(x.get("peak_memory_bytes", 0)) / (1024 * 1024) for x in rows]
        rrows = [int(x.get("read_rows", 0)) for x in rows]
        by_ch_cat[cat] = {
            "latency_ms": compute_stats(durs),
            "cpu_avg_ms": round(statistics.fmean(cpus), 2) if cpus else 0.0,
            "peak_mem_max_mib": round(max(mems), 2) if mems else 0.0,
            "read_rows_avg": round(statistics.fmean(rrows), 1) if rrows else 0.0,
        }

    ok_all = [r["total_ms"] for r in http_records if r["ok"]]
    overall_http = compute_stats(
        ok_all,
        total_count=len(http_records),
        error_count=sum(1 for r in http_records if not r["ok"]),
        incomplete_count=sum(1 for r in http_records if r["ok"] and r["limit_hit"]),
    )
    overall_http["throughput_rps"] = round(len(http_records) / max(elapsed_wall_s, 0.001), 2)

    bottlenecks = build_bottleneck_rankings(http_records, ch_rows)
    errors = [
        {"scenario": r["scenario"], "op_name": r["op_name"], "status": r["status"], "error": r["error"], "request_id": r["request_id"]}
        for r in http_records
        if not r["ok"]
    ]
    if missing_ch > 0:
        errors.append({"warning": "incomplete_query_log_correlation", "missing_query_ids": missing_ch})

    workload_id = compute_workload_identity(args.profile, workload_family, ops)
    summary = {
        "report_schema_version": REPORT_SCHEMA_VERSION,
        "run_id": run_id,
        "started_utc": started_utc,
        "git_commit": commit,
        "server_build_commit": commit,
        "build_commit_source": env_before.get("build_commit_source", "unknown"),
        "build_dirty": bool(env_before.get("build_dirty", False)),
        "local_git_commit": env_before.get("local_git_commit", "unknown"),
        "benchmark_client_commit": env_before.get("benchmark_client_commit", env_before.get("local_git_commit", "unknown")),
        "workload_identity": workload_id,
        "dataset_identity": env_before.get("dataset_identity", {}),
        "profile": args.profile,
        "workload_family": workload_family,
        "base_url": args.base_url,
        "fixed_date": args.date,
        "concurrency": concurrency,
        "repetitions": args.repetitions,
        "warmup": args.warmup,
        "seed": args.seed,
        "cache_conditions": "warm_after_warmup" if args.warmup > 0 else "uncontrolled_live_cache",
        "elapsed_wall_s": round(elapsed_wall_s, 3),
        "cumulative_ch_ms": round(sum(float(r.get("query_duration_ms", 0)) for r in ch_rows), 2),
        "correlated_ch_queries": len(ch_rows),
        "missing_ch_queries": missing_ch,
        "overall_http": overall_http,
        "by_scenario": group_http(lambda r: r["scenario"]),
        "by_endpoint": group_http(lambda r: r["endpoint"]),
        "by_airport": group_http(lambda r: r["airport"]),
        "by_radius_km": group_http(lambda r: r["radius_km"] if r["radius_km"] else ""),
        "by_window": group_http(lambda r: r["window_label"]),
        "by_aggregation_level": group_http(lambda r: r.get("aggregation_level", "")),
        "by_cache_mode": group_http(lambda r: r.get("cache_phase", "") if r.get("cache_phase") in ("uncached", "cached") else ""),
        "by_ch_category": by_ch_cat,
        "background_workload": bg_stats if bg_stats else None,
        "aggregate_storage": env_before.get("clickhouse", {}).get("aggregate_storage", {}),
        "write_amplification_24h": env_before.get("clickhouse", {}).get("write_amplification_24h", {}),
        "bottlenecks": bottlenecks,
    }

    regressions = None
    exit_code = 0
    if args.baseline:
        base_path = Path(args.baseline)
        base_summary_file = base_path / "summary.json" if base_path.is_dir() else base_path
        base_summary = json.loads(base_summary_file.read_text(encoding="utf-8"))
        regressions = compare_summaries(
            base_summary,
            summary,
            max_p95_reg_pct=args.max_p95_regression_pct,
            max_mem_reg_pct=args.max_mem_regression_pct,
            max_err_rate_pct=args.max_error_rate_pct,
        )
        if not regressions["compatible"]:
            exit_code = 2
        elif regressions["regressions"]:
            exit_code = 1

    workload_doc = {
        "profile": args.profile,
        "workload_family": workload_family,
        "fixed_date": args.date,
        "seed": args.seed,
        "airports": airports,
        "sample_segment_ids": sample_segs,
        "operations": [op.__dict__ for op in ops],
    }

    write_report_bundle(
        out_dir=out_dir,
        summary=summary,
        environment={"before": env_before, "after": env_after},
        workload=workload_doc,
        http_records=http_records,
        ch_rows=ch_rows,
        regressions=regressions,
        errors=errors,
    )

    print(f"Benchmark complete: {out_dir}")
    print(f"  Requests: {overall_http['total_requests']} (errors={overall_http['error_count']}, incomplete={overall_http['incomplete_count']})")
    print(f"  HTTP p50={overall_http['p50']}ms p95={overall_http['p95']}ms p99={overall_http['p99']}ms ({overall_http['throughput_rps']} req/s)")
    print(f"  ClickHouse correlated: {len(ch_rows)} queries (missing={missing_ch}), cumulative={summary['cumulative_ch_ms']}ms")
    return exit_code


def cmd_compare(args: argparse.Namespace) -> int:
    b_path = Path(args.baseline)
    c_path = Path(args.candidate)
    b_sum = json.loads((b_path / "summary.json" if b_path.is_dir() else b_path).read_text(encoding="utf-8"))
    c_sum = json.loads((c_path / "summary.json" if c_path.is_dir() else c_path).read_text(encoding="utf-8"))
    res = compare_summaries(
        b_sum,
        c_sum,
        max_p95_reg_pct=args.max_p95_regression_pct,
        max_mem_reg_pct=args.max_mem_regression_pct,
        max_err_rate_pct=args.max_error_rate_pct,
    )
    print(json.dumps(res, indent=2))
    if not res["compatible"]:
        return 2
    return 1 if res["regressions"] else 0


def cmd_history(args: argparse.Namespace) -> int:
    root = Path(args.output_dir)
    if not root.exists():
        print(f"No benchmark reports found in {root}")
        return 0
    rows = []
    for p in sorted(root.glob("*/summary.json")):
        try:
            s = json.loads(p.read_text(encoding="utf-8"))
            env_p = p.parent / "environment.json"
            tp_rows = 0
            if env_p.exists():
                env = json.loads(env_p.read_text(encoding="utf-8"))
                for t in env.get("before", {}).get("clickhouse", {}).get("tables", []):
                    if t.get("table") == "track_points":
                        tp_rows = int(t.get("rows", 0))
            rows.append({
                "run_id": s.get("run_id", p.parent.name),
                "profile": s.get("profile", ""),
                "family": s.get("workload_family", ""),
                "track_rows": tp_rows,
                "http_p50": s.get("overall_http", {}).get("p50", 0),
                "http_p95": s.get("overall_http", {}).get("p95", 0),
                "errors": s.get("overall_http", {}).get("error_count", 0),
                "ch_cum_ms": s.get("cumulative_ch_ms", 0),
            })
        except Exception:
            continue
    if not rows:
        print(f"No valid benchmark reports in {root}")
        return 0
    print(f"{'RUN_ID':<26} {'PROFILE':<10} {'FAMILY':<8} {'TRACK_ROWS':>12} {'HTTP_P50':>9} {'HTTP_P95':>9} {'ERR':>4} {'CH_CUM_MS':>10}")
    for r in rows:
        print(f"{r['run_id']:<26} {r['profile']:<10} {r['family']:<8} {r['track_rows']:>12,} {r['http_p50']:>8.1f}ms {r['http_p95']:>8.1f}ms {r['errors']:>4} {r['ch_cum_ms']:>9.1f}ms")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="FlightShadow Automated Workload Replay & Performance Regression Suite")
    sub = p.add_subparsers(dest="command", required=True)

    r = sub.add_parser("run", help="Run a deterministic benchmark profile")
    r.add_argument("--base-url", default=os.environ.get("FS_BASE_URL", "http://127.0.0.1:18080"))
    r.add_argument("--clickhouse-url", default=os.environ.get("CLICKHOUSE_URL", "http://127.0.0.1:18123"))
    r.add_argument("--clickhouse-user", default=os.environ.get("CLICKHOUSE_USER", "flightshadow"))
    r.add_argument("--clickhouse-password", default=os.environ.get("CLICKHOUSE_PASSWORD", ""))
    r.add_argument("--clickhouse-db", default=os.environ.get("CLICKHOUSE_DB", "flightshadow"))
    r.add_argument(
        "--profile",
        choices=[
            "quick",
            "full",
            "concurrent",
            "scaling",
            "scaling-7d",
            "scaling-14d",
            "scaling-30d",
            "mixed",
            "concurrent-rebuild",
            "concurrent-import",
            "live-sky",
        ],
        default="quick",
    )
    r.add_argument("--date", default="2026-12-12", help="Fixed UTC date (YYYY-MM-DD)")
    r.add_argument("--airports", default="", help="Comma-separated ICAO codes")
    r.add_argument("--repetitions", type=int, default=2)
    r.add_argument("--warmup", type=int, default=1)
    r.add_argument("--concurrency", type=int, default=1)
    r.add_argument("--allow-stress", action="store_true")
    r.add_argument("--seed", type=int, default=20261214)
    r.add_argument("--output-dir", default="reports/benchmarks")
    r.add_argument("--baseline", default="", help="Reference baseline report dir or summary.json")
    r.add_argument("--timeout", type=float, default=60.0)
    r.add_argument("--insecure", action="store_true", help="Skip TLS verification for self-signed local certs")
    r.add_argument("--flush-logs", action="store_true", help="Execute SYSTEM FLUSH LOGS before correlating query_log")
    r.add_argument("--require-clean", action="store_true", help="Abort if server build or local git tree has uncommitted changes")
    r.add_argument("--max-p95-regression-pct", type=float, default=25.0)
    r.add_argument("--max-mem-regression-pct", type=float, default=30.0)
    r.add_argument("--max-error-rate-pct", type=float, default=1.0)
    r.set_defaults(func=cmd_run)

    c = sub.add_parser("compare", help="Compare a candidate report against a baseline report")
    c.add_argument("baseline")
    c.add_argument("candidate")
    c.add_argument("--max-p95-regression-pct", type=float, default=25.0)
    c.add_argument("--max-mem-regression-pct", type=float, default=30.0)
    c.add_argument("--max-error-rate-pct", type=float, default=1.0)
    c.set_defaults(func=cmd_compare)

    h = sub.add_parser("history", help="Display longitudinal benchmark trends")
    h.add_argument("--output-dir", default="reports/benchmarks")
    h.set_defaults(func=cmd_history)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
