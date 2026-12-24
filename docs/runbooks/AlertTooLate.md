# AlertTooLate

5% of the alerts arrive more than 30 minutes after the tender was published or changed (NFR-4).

Check first:

1. **The queue:** [QueueBacklog](QueueBacklog.md) and [OldJobWaiting](OldJobWaiting.md).
2. **The mail server:** `nivida_alert_retries_total`. An alert that needed a retry is late.
3. **The process was down?** Alerts that waited meanwhile count as late once.
