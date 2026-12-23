# SourcePaused

A source is paused and had a failed run in the last day. Usually the circuit breaker paused it after 5 failed runs in a row (see [collector](../modules/collector.md#collection-runs-and-retries)). No new tenders come from this portal meanwhile. The breaker tests the portal after 1 hour, then with a doubled pause up to 24 hours, and turns the source on again by itself when a test succeeds. It can also mean that an admin paused a failing source on purpose; then nothing needs to be done.

Check first:

1. **Why it failed:** `GET /admin/sources/{id}/runs`, the `status`, `detail` and `error` of the last 5 runs.
2. **The portal itself:** open its tender list in a browser. `error`: is the portal down? `layout_changed`: did the page change, so the selectors in the source's settings need an update? `blocked`, `captcha` or `js_required`: the portal is refusing the collector.
3. **Turn it on again** without waiting for the next test, once the cause is fixed: `PATCH /admin/sources/{id}` with `{ "status": "active" }`. This sets the failure count back to 0. If the next runs fail too, the source is paused again after 5.
