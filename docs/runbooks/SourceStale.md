# SourceStale

An active source has had no good run for more than 6 hours. A source that is scheduled less often than that always fires; then the rule needs another limit.

Check first:

1. **The last runs:** `GET /admin/sources/{id}/runs`, `status` and `error`.
2. **No runs at all?** Look at `next_run_at` of the source, and at `nivida_collector_runs_skipped_total`: a run that never ends blocks the next one.
3. **The portal in a browser:** is it down?
