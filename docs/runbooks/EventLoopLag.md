# EventLoopLag

The event loop is more than half a second late for 5 minutes, so every request and job waits.

Check first:

1. **What was running:** the log lines of that time, above all document, matching and collection jobs.
2. **CPU of the machine:** the OCR service and PostgreSQL may take it all.
3. **A big page or answer:** a portal page that takes long to parse blocks the process; pause that source.
