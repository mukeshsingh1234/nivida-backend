# QueueBacklog

More than 2000 jobs have been waiting for 15 minutes. New tenders and alerts are late.

Check first:

1. **Which topic:** `nivida_queue_jobs_pending` by `topic`.
2. **Are jobs finishing?** `nivida_queue_jobs_processed_total`. If nothing moves, look for errors in the log and restart the process.
3. **Slow or many?** `nivida_queue_job_duration_seconds`: slow jobs point to a portal, OCR, the AI or the mail server. A new source with many tenders needs only time.
