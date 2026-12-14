-- FlightShadow Query Observability: Top Slowest & Heaviest Queries with Request Correlation

SELECT
    event_time,
    JSONExtractString(log_comment, 'category') AS category,
    JSONExtractString(log_comment, 'detail') AS detail,
    JSONExtractString(log_comment, 'request_id') AS request_id,
    query_id,
    query_duration_ms AS dur_ms,
    round(ProfileEvents['OSCPUVirtualTimeMicroseconds'] / 1000.0, 1) AS cpu_ms,
    formatReadableSize(memory_usage) AS mem,
    read_rows,
    formatReadableSize(read_bytes) AS read_sz,
    result_rows
FROM system.query_log
WHERE type = 'QueryFinish'
  AND user = 'flightshadow'
  AND JSONExtractString(log_comment, 'app') = 'flightshadow'
  AND event_time >= now() - INTERVAL 7 DAY
ORDER BY query_duration_ms DESC
LIMIT 25
FORMAT PrettyCompactMonoBlock;
