# AppDown

Prometheus cannot read the metrics of the process for 2 minutes. The API, the collector and all alerts are probably down.

Check first:

1. **Is it running?** `docker compose ps`, or the process manager of the server. If it restarts again and again, the last lines of the log say why; a missing or wrong env var stops it at start-up.
2. **Is only the metrics port gone?** `GET /health` on the API port. If it answers, look at `METRICS_PORT` and the network between Prometheus and the app.
3. **The last deploy:** if it started then, go back to the version before.
