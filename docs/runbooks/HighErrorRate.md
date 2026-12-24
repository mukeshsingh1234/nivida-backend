# HighErrorRate

More than 2% of the requests got a 5xx answer for 5 minutes.

Check first:

1. **Which route:** `nivida_http_requests_total{status_class="5xx"}` by `route`.
2. **The error:** search the log for level error; the `request_id` is the one in the answer the user got.
3. **The database:** `GET /health` shows `db`. Also look at DBPoolExhausted.
