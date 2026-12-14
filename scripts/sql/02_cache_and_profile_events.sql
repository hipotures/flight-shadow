-- FlightShadow Query Observability: Cache Efficiency, Pruning & ProfileEvents Breakdown
-- Evaluates mark cache hit ratio, granule/part pruning, compressed vs OS disk reads, and decompression work.

SELECT
    JSONExtractString(log_comment, 'category') AS category,
    count() AS queries,
    round(avg(ProfileEvents['SelectedParts']), 1) AS avg_parts,
    round(avg(ProfileEvents['SelectedMarks']), 1) AS avg_marks,
    sum(ProfileEvents['MarkCacheHits']) AS mark_hits,
    sum(ProfileEvents['MarkCacheMisses']) AS mark_misses,
    round(
        100.0 * sum(ProfileEvents['MarkCacheHits'])
        / nullIf(sum(ProfileEvents['MarkCacheHits']) + sum(ProfileEvents['MarkCacheMisses']), 0),
        1
    ) AS mark_hit_pct,
    formatReadableSize(round(avg(ProfileEvents['ReadCompressedBytes']))) AS avg_compressed_read,
    formatReadableSize(round(avg(ProfileEvents['OSReadBytes']))) AS avg_os_disk_read,
    round(avg(ProfileEvents['ReadBufferFromFileDescriptorReadBytes']) / 1048576.0, 2) AS avg_fd_read_mib,
    round(avg(ProfileEvents['UserTimeMicroseconds']) / 1000.0, 2) AS avg_user_ms,
    round(avg(ProfileEvents['SystemTimeMicroseconds']) / 1000.0, 2) AS avg_sys_ms
FROM system.query_log
WHERE type = 'QueryFinish'
  AND user = 'flightshadow'
  AND JSONExtractString(log_comment, 'app') = 'flightshadow'
  AND event_time >= now() - INTERVAL 7 DAY
GROUP BY category
ORDER BY avg_marks DESC, queries DESC
FORMAT PrettyCompactMonoBlock;
