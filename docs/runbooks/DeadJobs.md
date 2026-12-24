# DeadJobs

More than 10 jobs of one topic failed for good within an hour.

Check first:

1. **The error:** Failed jobs in the admin pages (`GET /admin/dlq`), `last_error`. Usually all of them have the same one.
2. **The cause:** the portal, storage, the AI key or the mail server, depending on the topic.
3. **Replay** the jobs from the same page once the cause is fixed.
