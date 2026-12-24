# SourceBlocked

A portal refused the collector 3 times in an hour.

Check first:

1. **What it answered:** `GET /admin/sources/{id}/runs`, `detail` and `http_status`: blocked, captcha, js_required or rate_limited.
2. **The portal in a browser:** does it now ask for a CAPTCHA or a login?
3. **Run it less often** or pause the source. After 5 failed runs it is paused by itself, see [SourcePaused](SourcePaused.md).
