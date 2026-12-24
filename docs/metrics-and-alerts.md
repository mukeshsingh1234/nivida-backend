# Nivida - Metrics and Alerts

The backend LLD says we watch the system with Prometheus. This document is the full list: what each process exposes, what every metric means, and which alerts fire on it. If a metric is not in this list, it should not be added in code without updating this page first.

## How monitoring works

The API and the worker both use prom-client and expose GET /metrics on an internal port (9100), not on the public API port. Prometheus scrapes both every 15 seconds and keeps 15 days of data. Grafana reads from Prometheus for the dashboards, and Alertmanager sends the alerts. Each rule below has a for duration, so a short spike does not wake anyone up; the condition has to stay true for that long.

```
Express API  :9100/metrics  ┐
                             ├──>  Prometheus (scrape 15s)  ──>  Grafana dashboards
Worker       :9100/metrics  ┘                │
                                             └──>  Alertmanager  ──>  WhatsApp / email
```

## Metric types we use

| Type | What it is | Example in Nivida |
| :---- | :---- | :---- |
| Counter | A number that only goes up and resets on restart. We always read it with rate() or increase(), never the raw value. | nivida\_alerts\_sent\_total |
| Gauge | A value that goes up and down, read as it is. | nivida\_queue\_jobs\_pending |
| Histogram | Counts values into buckets, so we can get p50, p95 and p99 with histogram\_quantile() and add them up across processes. | nivida\_http\_request\_duration\_seconds |
| Summary | Not used. Its quantiles are worked out inside one process and cannot be combined across the API and worker. | \- |

## Naming and label rules

```
* Every metric we write starts with nivida_ so it does not mix with the default ones.
* Names are snake_case and end with the base unit: _seconds, _bytes, _rupees. Counters end with _total.
* Labels only take values from a small fixed set: route, method, status_class, topic, source, channel, outcome. Never user_id, tender_id, email or a raw URL, because each new value creates a new time series and Prometheus slows down.
* route is the Express route pattern (/tenders/:id), not the real path.
* HTTP histograms use buckets 0.05, 0.1, 0.25, 0.5, 1, 2.5 and 5 seconds. Job histograms use 0.5, 1, 5, 15, 30, 60 and 120 seconds. nivida\_collector\_run\_duration\_seconds uses 1, 5, 15, 30, 60, 120, 180, 300 and 600 seconds, because a run can include the 2-minute retry wait.
```

## Generic metrics

These are the same for any Node service. The first group comes free from collectDefaultMetrics(); the rest we add once in a shared metrics.ts and every module uses them.

| Metric | Type | Labels | What it tells us |
| :---- | :---- | :---- | :---- |
| process\_cpu\_seconds\_total | counter | \- | CPU used by the process (default) |
| process\_resident\_memory\_bytes | gauge | \- | Memory in RAM (default) |
| nodejs\_heap\_size\_used\_bytes | gauge | \- | JS heap in use; a steady climb means a leak (default) |
| nodejs\_eventloop\_lag\_seconds | gauge | \- | How late the event loop is; high means something is blocking it (default) |
| nodejs\_gc\_duration\_seconds | histogram | kind | Time spent in garbage collection (default) |
| nivida\_build\_info | gauge | version, commit | Always 1; tells us which build is running |
| nivida\_http\_requests\_total | counter | route, method, status\_class | Requests per route; status\_class is 2xx, 4xx or 5xx |
| nivida\_http\_request\_duration\_seconds | histogram | route, method | How long requests take |
| nivida\_http\_requests\_in\_flight | gauge | \- | Requests being handled right now |
| nivida\_queue\_jobs\_processed\_total | counter | topic, outcome | Jobs done; outcome is success, retry or dead |
| nivida\_queue\_job\_duration\_seconds | histogram | topic | How long one job takes |
| nivida\_queue\_jobs\_pending | gauge | topic | Jobs waiting in the DbQueue |
| nivida\_queue\_oldest\_pending\_age\_seconds | gauge | topic | Age of the oldest waiting job |
| nivida\_db\_pool\_connections | gauge | state | Postgres pool: idle, used, waiting |
| nivida\_db\_query\_duration\_seconds | histogram | operation | Query time; operation is the repository method name |
| nivida\_external\_requests\_total | counter | target, outcome | Calls to portals, AI API, OCR service, WhatsApp, email |
| nivida\_external\_request\_duration\_seconds | histogram | target | How long those calls take |

## Module metrics

Each module adds a few metrics that only make sense for it. They are created in the module's own metrics.ts so the owner of the module owns them too.

| Module | Metric | Type and labels | What it tells us |
| :---- | :---- | :---- | :---- |
| collector | nivida\_collector\_runs\_total | counter; source, status | Scrape runs; status is ok, failed, blocked or layout\_changed |
| collector | nivida\_collector\_run\_duration\_seconds | histogram; source | How long a full run of one portal takes |
| collector | nivida\_collector\_tenders\_found\_total | counter; source | Tender rows seen on the portal |
| collector | nivida\_collector\_last\_success\_timestamp\_seconds | gauge; source | Unix time of the last good run |
| collector | nivida\_collector\_runs\_skipped\_total | counter; source | Scheduled runs skipped because the previous run of the source was still going |
| collector | nivida\_collector\_source\_paused | gauge; source | 1 if an admin or the circuit breaker paused the source |
| collector | nivida\_collector\_bypass\_total | counter; source, method, outcome | Bot-protection bypasses; method is browser, proxy, captcha\_ocr or captcha\_service |
| collector | nivida\_captcha\_solver\_cost\_rupees\_total | counter | Money spent on the CAPTCHA-solving service |
| processor | nivida\_processor\_tenders\_total | counter; result | Result is new, amended, duplicate or rejected |
| processor | nivida\_processor\_stage\_duration\_seconds | histogram; stage | Time per stage: download, extract, ai, embed, save |
| processor | nivida\_documents\_total | counter; protection | Documents read; protection is none, password or captcha |
| processor | nivida\_duplicates\_total | counter; method | Duplicates found; method is exact\_key, score or doc\_hash |
| processor | nivida\_ai\_tokens\_total | counter; kind | AI tokens used; kind is input or output |
| processor | nivida\_ai\_cost\_rupees\_total | counter | Money spent on the AI API |
| processor | nivida\_ai\_extraction\_failures\_total | counter; reason | Reason is bad\_json, timeout, refused or unavailable |
| matcher | nivida\_matches\_total | counter | Tender and user pairs above the match threshold |
| matcher | nivida\_match\_candidates | histogram | Users checked per tender before scoring |
| matcher | nivida\_feedback\_total | counter; relevant, via | Feedback answers; via is app or link |
| matcher | nivida\_feedback\_relevant\_ratio | gauge | Share of feedback marked relevant over the last 7 days |
| notifier | nivida\_alerts\_sent\_total | counter; channel, outcome | Alerts handed to WhatsApp or email; outcome is sent or failed |
| notifier | nivida\_alerts\_delivered\_total | counter; channel | Delivery confirmed by the provider webhook |
| notifier | nivida\_alerts\_dead\_total | counter; channel | Alerts that gave up after all retries |
| notifier | nivida\_alert\_delay\_seconds | histogram; channel | Tender published, or changed, to alert sent. NFR-4 target is 30 minutes; daily digests are left out |
| notifier | nivida\_alert\_retries\_total | counter; channel | Retry attempts |
| notifier | nivida\_unsubscribes\_total | counter; channel, via | Channels turned off; via is link, list\_header, whatsapp\_stop, spam\_complaint or settings |
| notifier | nivida\_spam\_complaints\_total | counter; channel | Alerts the user reported as spam |
| accounts | nivida\_otp\_requests\_total | counter; outcome | OTP requests; outcome is sent or rate\_limited |
| accounts | nivida\_logins\_total | counter; outcome | Logins; outcome is success, invalid or locked |

## Alert rules

We alert on what the user would feel (errors, slow pages, late alerts, missing tenders), not on every internal number. All rules live in ops/prometheus/rules/nivida.yml. All rules of the table are there except SpamComplaints, whose metrics need the email provider's webhook. Prometheus and Alertmanager are not set up yet, so no alert is sent to anyone yet. AppDown expects scrape jobs named nivida-..., for example nivida-api. The numbers below are where we start; after the first month we will tune them from real data.

| Alert | Expression | For | Severity | What to check first |
| :---- | :---- | :---- | :---- | :---- |
| AppDown | up{job=\~"nivida-.\*"} \== 0 | 2m | critical | Is the process running? Its log, last deploy |
| HighErrorRate | sum(rate(nivida\_http\_requests\_total{status\_class="5xx"}\[5m\])) / sum(rate(nivida\_http\_requests\_total\[5m\])) \> 0.02 | 5m | critical | Error logs by request\_id, DB health |
| SlowAPI | histogram\_quantile(0.95, sum by (le) (rate(nivida\_http\_request\_duration\_seconds\_bucket\[5m\]))) \> 1 | 10m | warning | Slow queries, DB pool waiting |
| QueueBacklog | sum(nivida\_queue\_jobs\_pending) \> 2000 | 15m | critical | Is the worker alive? Which topic is growing |
| OldJobWaiting | max(nivida\_queue\_oldest\_pending\_age\_seconds) \> 900 | 5m | warning | A stuck job or a dead worker |
| DeadJobs | increase(nivida\_queue\_jobs\_processed\_total{outcome="dead"}\[1h\]) \> 10 | 0m | warning | Admin DLQ page, last\_error |
| SourceBlocked | increase(nivida\_collector\_runs\_total{status="blocked"}\[1h\]) \>= 3 | 0m | warning | Portal blocked our IP or added a captcha |
| SourceStale | time() \- nivida\_collector\_last\_success\_timestamp\_seconds \> 21600 and nivida\_collector\_source\_paused \== 0 | 10m | critical | No new tenders from this portal for 6 hours |
| SourcePaused | nivida\_collector\_source\_paused \== 1 and on (source) sum by (source) (increase(nivida\_collector\_runs\_total{status\!="ok"}\[1d\])) \> 0 | 0m | warning | The circuit breaker paused the source after 5 failed runs: last runs and their error, then resume it. Also fires when an admin pauses a source that failed in the last day |
| LayoutChanged | increase(nivida\_collector\_runs\_total{status="layout\_changed"}\[30m\]) \> 0 | 0m | warning | Portal HTML changed; fix the adapter selectors |
| AlertFailureRate | sum(rate(nivida\_alerts\_sent\_total{outcome="failed"}\[1h\])) / sum(rate(nivida\_alerts\_sent\_total\[1h\])) \> 0.10 | 15m | critical | WhatsApp or email provider status, template approval |
| AlertTooLate | histogram\_quantile(0.95, sum by (le) (rate(nivida\_alert\_delay\_seconds\_bucket\[1h\]))) \> 1800 | 30m | warning | NFR-4 at risk; queue backlog or slow AI |
| AIErrors | sum(rate(nivida\_ai\_extraction\_failures\_total\[15m\])) / sum(rate(nivida\_processor\_tenders\_total\[15m\])) \> 0.20 | 15m | warning | AI API status, prompt or schema change |
| AIBudget | increase(nivida\_ai\_cost\_rupees\_total\[24h\]) \> 0.8 \* 500 | 0m | warning | Daily budget (500 is a placeholder) almost used |
| DBPoolExhausted | nivida\_db\_pool\_connections{state="waiting"} \> 0 | 5m | warning | Long transactions, pool size |
| EventLoopLag | max(nodejs\_eventloop\_lag\_seconds) \> 0.5 | 5m | warning | Sync work in a handler, a big JSON parse |
| HighMemory | process\_resident\_memory\_bytes \> 1.5e9 | 15m | warning | Heap trend for a leak |
| SpamComplaints | sum(increase(nivida\_spam\_complaints\_total{channel="email"}\[7d\])) / sum(increase(nivida\_alerts\_delivered\_total{channel="email"}\[7d\])) \> 0.001 | 1h | critical | Gmail starts sending us to spam near 0.3 percent; check alert volume and relevance, make the unsubscribe link more visible |
| RelevantRateDrop | nivida\_feedback\_relevant\_ratio \< 0.4 | 1d | info | Matching quality fell; check recent changes |
| LoginFailures | sum(rate(nivida\_logins\_total{outcome=\~"invalid\|locked"}\[10m\])) \> 1 | 10m | warning | Someone guessing OTPs; check IPs in logs |

After a restart the collector sets the last good run and the paused flag of every source from the database, and starts its run counters at 0. Without that SourceStale would stay silent after a restart, and increase() would miss the first failed run.

Rates are always a ratio of two rates over the same window, so a quiet night with very little traffic does not look like a failure.

## Who gets told

| Severity | Where it goes | Expected response |
| :---- | :---- | :---- |
| critical | WhatsApp to the on-call number and email | Look within 15 minutes, any time |
| warning | Email and the Grafana alerts panel | Look the same working day |
| info | Weekly report only | Review in the weekly meeting |

Alertmanager groups alerts by alertname and source, waits 30 seconds before the first message and repeats an unresolved alert every 4 hours, so one bad portal does not send 50 messages.

```
* Every alert has a runbook_url label pointing to docs/runbooks/<AlertName>.md with the first three things to check.
* Rules are checked in CI with promtool check rules and promtool test rules, using small test series for each alert (ops/prometheus/tests/nivida.test.yml).
```
