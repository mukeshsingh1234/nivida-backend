# OldJobWaiting

A job that is due has been waiting for more than 15 minutes. Jobs that wait for the time of their next retry do not count.

Check first:

1. **Which topic:** `nivida_queue_oldest_pending_age_seconds` by `topic`.
2. **Is something holding the queue?** `queue_jobs` with status `running`: a few long jobs (documents, OCR) can take every place.
3. **Is the queue working?** See [QueueBacklog](QueueBacklog.md).
