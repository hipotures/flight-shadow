-- FlightShadow Query Observability: Frequency, Latency Percentiles, CPU, Memory & Read Volume by Category
-- Usage: clickhouse-client --port 19000 --user flightshadow --password ... --queries-file scripts/sql/01_category_latency_and_volume.sql

SELECT
    if(log_comment != '', JSONExtractString(log_comment, 'category'), 'untagged') AS category,
    count() AS queries,
    round(quantileExact(0.50)(query_duration_ms), 1) AS p50_ms,
    round(quantileExact(0.90)(query_duration_ms), 1) AS p90_ms,
    round(quantileExact(0.95)(query_duration_ms), 1) AS p95_ms,
    round(quantileExact(0.99)(query_duration_ms), 1) AS p99_ms,
    max(query_duration_ms) AS max_ms,
    round(avg(ProfileEvents['OSCPUVirtualTimeMicroseconds']) / 1000.0, 2) AS avg_cpu_ms,
    formatReadableSize(max(memory_usage)) AS peak_mem,
    round(avg(read_rows)) AS avg_read_rows,
    formatReadableSize(round(avg(read_bytes))) AS avg_read_bytes,
    round(avg(result_rows)) AS avg_result_rows
FROM system.query_log
WHERE type = 'QueryFinish'
  AND user = 'flightshadow'
  AND JSONExtractString(log_comment, 'app') = 'flightshadow'
  AND event_time >= now() - INTERVAL 7 DAY
GROUP BY category
ORDER BY queries DESC, p95_ms DESC
FORMAT PrettyCompactMonoBlock;
