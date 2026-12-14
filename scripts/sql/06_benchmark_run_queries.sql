-- Inspect all ClickHouse queries belonging to a specific FlightShadow benchmark run
-- (or list recent benchmark runs recorded in system.query_log).
--
-- Every request sent by `scripts/benchmark.py` carries `X-Benchmark-Run` and
-- `X-Benchmark-Scenario`, which `fs-server` propagates into `log_comment` JSON.

-- 1) Summary of recent benchmark runs (with commit tag)
SELECT
    JSONExtractString(log_comment, 'benchmark_run') AS benchmark_run,
    JSONExtractString(log_comment, 'benchmark_commit') AS benchmark_commit,
    count() AS queries,
    round(sum(query_duration_ms), 1) AS total_ch_ms,
    round(quantile(0.50)(query_duration_ms), 1) AS p50_ms,
    round(quantile(0.95)(query_duration_ms), 1) AS p95_ms,
    formatReadableSize(max(memory_usage)) AS max_peak_mem,
    sum(read_rows) AS total_read_rows,
    min(event_time) AS first_query_utc,
    max(event_time) AS last_query_utc
FROM system.query_log
WHERE type = 'QueryFinish'
  AND JSONExtractString(log_comment, 'app') = 'flightshadow'
  AND JSONExtractString(log_comment, 'benchmark_run') != ''
GROUP BY benchmark_run, benchmark_commit
ORDER BY last_query_utc DESC
LIMIT 20
FORMAT PrettyCompact;

-- 2) To inspect one specific benchmark run by scenario and category, filter by:
--    WHERE type = 'QueryFinish'
--      AND JSONExtractString(log_comment, 'benchmark_run') = '<RUN_ID>'
