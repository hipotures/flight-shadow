-- FlightShadow Query Observability: System Log Storage Health & Retention Verification

SELECT
    t.name AS log_table,
    t.engine,
    t.total_rows,
    formatReadableSize(t.total_bytes) AS disk_size,
    count(p.name) AS active_parts,
    extract(t.create_table_query, 'TTL event_date \\+ toIntervalDay\\([0-9]+\\)') AS ttl_policy
FROM system.tables AS t
LEFT JOIN system.parts AS p
    ON p.database = t.database AND p.table = t.name AND p.active = 1
WHERE t.database = 'system'
  AND t.name IN (
      'query_log',
      'query_thread_log',
      'trace_log',
      'query_metric_log',
      'part_log',
      'metric_log',
      'asynchronous_metric_log'
  )
GROUP BY t.name, t.engine, t.total_rows, t.total_bytes, t.create_table_query
ORDER BY t.name ASC
FORMAT PrettyCompactMonoBlock;
