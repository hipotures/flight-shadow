#!/usr/bin/env python3
"""
M4 Benchmark Suite:
1. Phase A: 7-day archive storage, availability latency, and 50/100/250/500 km regional query benchmarks.
2. Phase B: Precomputed `flow_cells_hourly` vs on-the-fly raw `track_points` flow aggregation benchmarks.
"""
import json, statistics, time, urllib.request

BASE = "http://127.0.0.1:18080"
CH = "http://127.0.0.1:18123/?user=flightshadow&password=flightshadow_local"

AIRPORTS = {
    "EPKK": (50.0777, 19.7848),
    "EGLL": (51.4706, -0.461941),
    "KJFK": (40.6398, -73.7789),
}


def ch_sql(sql):
    req = urllib.request.Request(CH, data=sql.encode("utf-8"), method="POST")
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8").strip()


def http_get(path):
    t0 = time.monotonic()
    with urllib.request.urlopen(f"{BASE}{path}", timeout=60) as r:
        body = r.read()
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        return {
            "status": r.status,
            "bytes": len(body),
            "wall_ms": round(elapsed_ms, 2),
            "request_id": r.headers.get("X-Request-Id", ""),
            "query_id": r.headers.get("X-ClickHouse-Query-Id", ""),
            "server_timing": r.headers.get("Server-Timing", ""),
            "body": body,
        }


def query_log_for_qid(qid):
    if not qid:
        return {}
    first_qid = qid.split(",")[0].strip()
    ch_sql("SYSTEM FLUSH LOGS")
    raw = ch_sql(
        f"SELECT query_duration_ms, read_rows, read_bytes, memory_usage, "
        f"round((ProfileEvents['UserTimeMicroseconds'] + ProfileEvents['SystemTimeMicroseconds'])/1000.0, 2) AS cpu_ms "
        f"FROM system.query_log WHERE query_id = '{first_qid}' AND type = 'QueryFinish' "
        f"ORDER BY event_time DESC LIMIT 1 FORMAT JSONCompact"
    )
    rows = json.loads(raw).get("data", [])
    if not rows:
        return {}
    r = rows[0]
    return {
        "ch_ms": r[0],
        "read_rows": r[1],
        "read_bytes": r[2],
        "peak_mem_bytes": r[3],
        "cpu_ms": r[4],
    }


def bench_endpoint(path, runs=3):
    samples = []
    last = None
    for _ in range(runs):
        res = http_get(path)
        samples.append(res["wall_ms"])
        last = res
    ql = query_log_for_qid(last["query_id"])
    return {
        "wall_p50_ms": round(statistics.median(samples), 2),
        "wall_min_ms": round(min(samples), 2),
        "wall_max_ms": round(max(samples), 2),
        "bytes": last["bytes"],
        "server_timing": last["server_timing"],
        **ql,
    }


def main():
    out = {}

    # 1. Storage stats across all tables
    tables_raw = ch_sql(
        "SELECT table, sum(rows), sum(bytes_on_disk), sum(data_compressed_bytes), "
        "sum(data_uncompressed_bytes), count() "
        "FROM system.parts WHERE database='flightshadow' AND active "
        "GROUP BY table ORDER BY sum(bytes_on_disk) DESC FORMAT JSONCompact"
    )
    out["table_storage"] = json.loads(tables_raw)["data"]

    # 2. Availability endpoint (20 warm runs)
    avail_walls = []
    avail_qids = []
    avail_body = None
    for _ in range(20):
        res = http_get("/api/v1/availability")
        avail_walls.append(res["wall_ms"])
        avail_qids.append(res["query_id"])
        avail_body = json.loads(res["body"].decode("utf-8"))
    avail_walls_sorted = sorted(avail_walls)
    out["availability"] = {
        "days_count": len(avail_body.get("days", [])),
        "days": avail_body.get("days", []),
        "wall_p50_ms": round(statistics.median(avail_walls), 2),
        "wall_p95_ms": round(avail_walls_sorted[int(0.95 * len(avail_walls_sorted))], 2),
        "last_query_log": query_log_for_qid(avail_qids[-1]),
    }
    print(f"Availability: {out['availability']['days_count']} days, p50={out['availability']['wall_p50_ms']}ms, ch_ms={out['availability']['last_query_log'].get('ch_ms')}ms")

    # 3. Phase A: 7-day regional track benchmarks (50, 100, 250, 500 km on 2026-12-12)
    out["regional_tracks_7d_db"] = {}
    cases = [
        ("EPKK_50km_1h", "EPKK", 50, "2026-12-12T12:00:00Z", "2026-12-12T13:00:00Z", 500000),
        ("EPKK_100km_24h", "EPKK", 100, "2026-12-12T00:00:00Z", "2026-12-13T00:00:00Z", 1000000),
        ("EPKK_250km_24h", "EPKK", 250, "2026-12-12T00:00:00Z", "2026-12-13T00:00:00Z", 1000000),
        ("EPKK_500km_1h", "EPKK", 500, "2026-12-12T12:00:00Z", "2026-12-12T13:00:00Z", 500000),
        ("EGLL_50km_1h", "EGLL", 50, "2026-12-12T12:00:00Z", "2026-12-12T13:00:00Z", 500000),
        ("EGLL_50km_24h", "EGLL", 50, "2026-12-12T00:00:00Z", "2026-12-13T00:00:00Z", 1000000),
        ("EGLL_250km_1h", "EGLL", 250, "2026-12-12T12:00:00Z", "2026-12-12T13:00:00Z", 500000),
        ("KJFK_250km_1h", "KJFK", 250, "2026-12-12T14:00:00Z", "2026-12-12T15:00:00Z", 500000),
    ]
    for name, ap, rad, st, en, mp in cases:
        lat, lon = AIRPORTS[ap]
        path = f"/api/v1/tracks/regional.bin?lat={lat}&lon={lon}&radius_km={rad}&start={st}&end={en}&max_points={mp}"
        m = bench_endpoint(path, runs=3)
        out["regional_tracks_7d_db"][name] = m
        print(f"Regional {name}: wall={m['wall_p50_ms']}ms ch={m.get('ch_ms')}ms read_rows={m.get('read_rows')} bytes={m['bytes']}")

    # 4. Phase B: Candidate Flow Aggregation Benchmark (precomputed vs raw on 7-day & 24h windows)
    out["flow_benchmarks"] = {}
    flow_cases = [
        ("EPKK_100km_7d_r6_pre", "EPKK", 100, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 6, "precomputed"),
        ("EPKK_100km_7d_r6_raw", "EPKK", 100, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 6, "raw"),
        ("EPKK_250km_7d_r5_pre", "EPKK", 250, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 5, "precomputed"),
        ("EPKK_500km_7d_r4_pre", "EPKK", 500, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 4, "precomputed"),
        ("EGLL_100km_7d_r6_pre", "EGLL", 100, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 6, "precomputed"),
        ("EGLL_250km_7d_r5_pre", "EGLL", 250, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 5, "precomputed"),
        ("EGLL_250km_7d_r5_raw", "EGLL", 250, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 5, "raw"),
        ("EGLL_500km_7d_r4_pre", "EGLL", 500, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 4, "precomputed"),
        ("KJFK_250km_7d_r5_pre", "KJFK", 250, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 5, "precomputed"),
        ("KJFK_500km_7d_r4_pre", "KJFK", 500, "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z", 4, "precomputed"),
        ("EPKK_50km_24h_r7_raw", "EPKK", 50, "2026-12-12T00:00:00Z", "2026-12-13T00:00:00Z", 7, "raw"),
    ]
    for name, ap, rad, st, en, res, src in flow_cases:
        lat, lon = AIRPORTS[ap]
        path = f"/api/v1/flow.bin?lat={lat}&lon={lon}&radius_km={rad}&start={st}&end={en}&h3_res={res}&source={src}"
        m = bench_endpoint(path, runs=3)
        out["flow_benchmarks"][name] = m
        print(f"Flow {name}: wall={m['wall_p50_ms']}ms ch={m.get('ch_ms')}ms read_rows={m.get('read_rows')} bytes={m['bytes']}")

    out_path = "/home/user/flightshadow-data/tmp/m4_bench_results.json"
    with open(out_path, "w") as f:
        json.dump(out, f, indent=2)
    print(f"Saved full M4 benchmark results to {out_path}")


if __name__ == "__main__":
    main()
