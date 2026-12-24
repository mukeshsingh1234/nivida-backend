# SlowAPI

5% of the requests take more than 1 second, for 10 minutes.

Check first:

1. **Which route:** `nivida_http_request_duration_seconds` by `route`.
2. **The database:** `nivida_db_pool_connections{state="waiting"}`, and long queries in `pg_stat_activity`.
3. **The process:** EventLoopLag, and whether big documents are being read at the same time.
