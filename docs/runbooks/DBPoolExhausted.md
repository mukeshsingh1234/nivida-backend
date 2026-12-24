# DBPoolExhausted

Queries have waited for a free connection for 5 minutes.

Check first:

1. **Long transactions:** `pg_stat_activity`, sessions that are active or idle in transaction, oldest first.
2. **Load:** did the queue or the number of requests grow at the same time?
3. **Pool size:** raise it only when the queries are fast, and stay below `max_connections` of PostgreSQL.
