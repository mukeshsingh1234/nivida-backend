# AIErrors

The AI failed for more than 20% of the tenders in the last 15 minutes. New tenders stay hidden until they are read.

Check first:

1. **The reason:** `nivida_ai_extraction_failures_total` by `reason`.
2. **unavailable or timeout:** the status page of the provider, the API key and its spend limit.
3. **bad_json or refused:** did the prompt, the schema or `AI_MODEL` change? Replay the failed jobs after the fix.
