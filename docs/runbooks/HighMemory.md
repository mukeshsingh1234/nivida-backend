# HighMemory

The process has used more than 1.5 GB for 15 minutes.

Check first:

1. **The trend:** `nodejs_heap_size_used_bytes`. A steady climb is a leak; a jump is usually a big document or ZIP.
2. **What was running:** document jobs in the log at the time of the jump.
3. **Restart** the process when it keeps growing; jobs that were running are tried again.
