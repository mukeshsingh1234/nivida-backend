# Nivida Backend Documentation

Start with [architecture.md](architecture.md), the root High Level Design. Then read the backend LLD and the module you are working on.

| Document | What it covers |
| :---- | :---- |
| [project-status.md](project-status.md) | What is built, what was checked and what is left |
| [architecture.md](architecture.md) | Root document: the whole system at a high level |
| [backend-lld.md](backend-lld.md) | How the backend is built: folders, layers, queue, REST API summary, testing, phases |
| [modules/collector.md](modules/collector.md) | Collector module: sources, plugins, bot detection |
| [modules/processor.md](modules/processor.md) | Processor module: pipeline, AI reading, documents, amendments, tender states |
| [modules/matcher.md](modules/matcher.md) | Matcher module: onboarding, embedding matching, scoring, feedback loop |
| [modules/notifier.md](modules/notifier.md) | Notifier module: channels, alert retries, dead letters |
| [modules/accounts.md](modules/accounts.md) | Accounts module: login, profile, alert channels |
| [api-contracts.md](api-contracts.md) | Every endpoint: request, response, status codes, error messages |
| [metrics-and-alerts.md](metrics-and-alerts.md) | Every Prometheus metric and alert rule |
| [runbooks/](runbooks/) | One page per alert: what to check first |
| [duplicate-detection.md](duplicate-detection.md) | Duplicate detection discovery |
| [coding-guidelines.md](coding-guidelines.md) | How to write code in this repo |
