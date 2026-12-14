-- FlightShadow Query Observability: Correlate an HTTP X-Request-Id across ClickHouse system logs
-- Replace 'req-REPLACE-ME' with the X-Request-Id header returned by fs-server.

WITH 'req-REPLACE-ME' AS target_request_id
SELECT
    event_time_microseconds,
    type,
    JSONExtractString(log_comment, 'category') AS category,
    JSONExtractString(log_comment, 'endpoint') AS endpoint,
    JSONExtractString(log_comment, 'detail') AS detail,
    query_id,
    query_duration_ms AS dur_ms,
    formatReadableSize(memory_usage) AS mem,
    read_rows,
    formatReadableSize(read_bytes) AS read_sz,
    result_rows,
    ProfileEvents['SelectedParts'] AS parts,
    ProfileEvents['SelectedMarks'] AS marks,
    ProfileEvents['OSCPUVirtualTimeMicroseconds'] AS cpu_us
FROM system.query_log
WHERE JSONExtractString(log_comment, 'request_id') = target_request_id
  AND type IN ('QueryFinish', 'ExceptionWhileProcessing')
ORDER BY event_time_microseconds ASC
FORMAT PrettyCompactMonoBlock;
