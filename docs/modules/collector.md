# Collector Module

Part of the [High Level Design](../architecture.md). Code: `src/modules/collector/`. The collector publishes tender.collected; the [processor](processor.md) consumes it.

## Overview

The collector module only fetches data. It does not clean, store or match tenders. Each source is a row of configuration in a source registry, and each source type is a plugin class that implements the CollectorPlugin interface.

```mermaid
classDiagram
    class CollectorPlugin {
        <<interface>>
        +type: SourceType
        +fetch(source, since) FetchResult
        +health(source) HealthStatus
    }
    class WebsiteCollector {
        selectors (CSS)
        pagination rule
    }
    class ApiJsonCollector {
        endpoint
        field map
        auth
    }
    class BrowserCollector {
        headless browser (Playwright)
        browser profile
    }
    class RssCollector {
        feedUrl (future)
    }
    CollectorPlugin <|.. WebsiteCollector
    CollectorPlugin <|.. ApiJsonCollector
    CollectorPlugin <|.. BrowserCollector
    CollectorPlugin <|.. RssCollector
```

*Collector plugin interface and the plugins that implement it*

| Part | Design |
| :---- | :---- |
| Collector interface | fetch(since) returns a list of raw tenders; health() reports ok, down or blocked |
| Plugins | WebsiteCollector (HTML pages with CSS/XPath selectors and paging), ApiJsonCollector (JSON APIs with a field map); later RssCollector, EmailCollector |
| Source registry | Table sources: name, type, base URL, settings (config\_json), schedule (5-field cron in UTC, parsed with cron-parser), active flag. Adding a portal of a known type needs only a new row. Admins manage it through /admin/sources |
| Scheduler | Runs each source on its own schedule (busy portals every 10 minutes, quiet ones hourly). Only one run per source at a time and only one retry - see Collection Runs and Retries |
| Bot detection | Every response is classified (ok, rate limited, JavaScript only, blocked, CAPTCHA, layout changed) and the collector works around the protection - see Handling bot detection |
| Output | Publishes one tender.collected event per raw tender; records every run in collection\_runs |

Example of a source configuration and the event it produces:

```
source:  { "name": "Uttarakhand eProcurement", "type": "website",
            "base_url": "https\://uktenders.gov.in", "schedule": "*/10 * * * *",
            "settings": { "list_path": "/nicgep/app?page=FrontEndLatestActiveTenders&service=page",
                          "table_selector": "#activeTenders", "row_selector": "tr",
                          "fields": { "external_id": "td:nth-child(5)", "title": "td:nth-child(5) a",
                                      "organisation": "td:nth-child(6)", "closing_at": "td:nth-child(3)",
                                      "detail_url": "td:nth-child(5) a@href" },
                          "next_page_selector": "a#linkNext@href", "pages": 3 } }

```
```
event tender.collected:
          { "source_id": 12, "external_id": "2026_UKPWD_123456_1",
            "title": "...", "organisation": "...", "closing_at": "2026-12-30T15:00",
            "detail_url": "...", "document_urls": ["...pdf"], "collected_at": "..." }
```

## Collection Runs and Retries

The scheduler must not pile up work for a source. If a portal is down for a few hours and the scheduler kept creating a new run every 10 minutes, each with its own retries, one source would end up with many runs waiting and many failed rows left behind. So collection follows three rules.

**1. One run per source at a time.** The sources table keeps next\_run\_at and running\_since. The scheduler picks a source only when next\_run\_at has passed and running\_since is empty, and it sets running\_since in the same UPDATE (FOR UPDATE SKIP LOCKED), so two ticks or two processes can never start the same source twice. If a run is still going when the next one is due, the new one is skipped, not queued, and nivida\_collector\_runs\_skipped\_total counts it. A run that has been going for more than 30 minutes is treated as dead and running\_since is cleared.

**2. Only one retry.** A run that fails with a temporary error (timeout, connection error, HTTP 5xx) is tried once more after 2 minutes. If the retry also fails, the run is recorded as failed in collection\_runs and the source simply waits for its next scheduled time. There is no long retry chain, because the next scheduled run is the real retry.

**3. Nothing is left behind.** Collection runs do not use queue\_jobs, so a failed run never becomes a dead job. The only record is one row in collection\_runs per run (with the retry counted in that row), and those rows are purged after 30 days (see Purging Old Rows). consecutive\_failures on the source counts failed runs in a row; it goes back to 0 after a good run. After 5 failed runs in a row the source is paused (the circuit breaker in Handling Bot Detection) and the admin is told, so the active flag is the last switch and not the only one.

```mermaid
flowchart TD
    T["Scheduler tick (every minute)"] --> D{"next_run_at passed<br/>and running_since empty?"}
    D -->|no| SK["Skip this source"]
    D -->|yes| L["Set running_since (same UPDATE)"] --> RUN["Run collector plugin"]
    RUN -->|ok| OK["collection_runs: ok<br/>consecutive_failures = 0"]
    RUN -->|temporary error| W["Wait 2 minutes"] --> RE["Retry once"]
    RE -->|ok| OK
    RE -->|fails again| F["collection_runs: failed<br/>consecutive_failures + 1"]
    F --> P{"5 failures in a row?"}
    P -->|yes| PA["Pause source, alert admin"] --> TE["Test run after 1 h,<br/>pause doubles up to 24 h"]
    TE -->|ok| OK
    TE -->|fails| PA
    P -->|no| N["Wait for next schedule"]
    OK --> E["Clear running_since,<br/>set next_run_at"]
    N --> E
```

*One source: one run at a time, one retry, then wait for the next schedule*

## Handling Bot Detection

Many government portals protect themselves from automated traffic with rate limits, JavaScript checks, CAPTCHAs and IP blocks. A collector that assumes every response is a normal page will either save nothing or keep hitting a site that has blocked it. Nivida treats protection as a normal outcome: the collector recognises what kind of protection it hit, works its way past it, and records what happened. The goal is that tenders keep flowing from every portal we need, while we never send more requests than a normal visitor would.

**Step 1 - Classify every response.** After each request a Response Classifier looks at the HTTP status code, the page text and whether the expected tender table is present, and gives the response one status:

| Status | How it is recognised | Action |
| :---- | :---- | :---- |
| ok | HTTP 200 and the tender table is found | Parse tenders and publish tender.collected |
| rate\_limited | HTTP 429, or a "too many requests" page | Wait for the Retry-After time, or back off (30 s, 1, 2, 4 min); lower this site's request rate |
| js\_required | Page is only a JavaScript loader or a "checking your browser" screen | Switch the source to the BrowserCollector plugin, which opens the page in a headless browser (Playwright) with a normal browser profile |
| blocked | HTTP 403 or an "access denied" page | Start a new session through the next proxy in the source's pool; if every proxy is blocked, the circuit breaker pauses the source |
| captcha | A CAPTCHA form appears on the page | Solve it: simple image and text CAPTCHAs (the most common kind on Indian portals) with OCR after cleaning the image; others through a CAPTCHA-solving service. Then repeat the request |
| layout\_changed | HTTP 200 but the expected table or fields are missing | Alert the admin to update this source's selectors; keep the last good data |
| error | Timeout, DNS or connection failure | Retry once after 2 minutes, then record the failure and wait for the next schedule (see Collection Runs and Retries) |

**Run status.** The classifier gives every response one of the seven statuses above; the run records it in collection\_runs.detail. collection\_runs.status, the admin API and nivida\_collector\_runs\_total use four values, mapped from the final result of the run (after any bypass):

| Classifier result (detail) | Run status |
| :---- | :---- |
| ok | ok |
| layout\_changed | layout\_changed |
| blocked, captcha, js\_required | blocked |
| rate\_limited, error | failed |

**Step 2 - Look like a normal visitor.** Each source has a browser profile in its config: a current browser user agent, normal browser headers, language en-IN, time zone Asia/Kolkata, and cookies kept for the whole session like a real visit. Requests to one site go one at a time with a random 2-6 second gap, and schedules are spread so a portal does not see a burst on the hour.

**Step 3 - Proxy pool.** A source can have a proxy pool (Indian IPs). The collector keeps one proxy per session and moves to the next one only when it is blocked. The health of each proxy is tracked, and a proxy that keeps failing is dropped from the pool.

**Step 4 - CAPTCHA solving.** The page's CAPTCHA image is cleaned (greyscale, threshold, noise removal) and read with PaddleOCR. If the portal rejects the answer, the collector tries once more with a fresh CAPTCHA and then sends it to the CAPTCHA-solving service. Every solve is recorded with its method and cost.

**Step 5 - Circuit breaker.** If a source still fails with blocked or captcha after the bypass methods (5 runs in a row, counted by consecutive\_failures), the breaker opens and the source is paused. After the pause one test run is made; if it succeeds the source returns to normal, otherwise the pause doubles (see Circuit Breaker below). This stops us from wasting proxies and solver credit on a portal that is down for everyone.

**Step 6 - Fallback sources.** Because collectors are plugins, a portal can also be covered another way: an official API or RSS feed, the portal's own email subscription, or an aggregator such as CPPP that republishes the same tenders. The fallback is used while the main source is paused.

**Step 7 - Visibility.** Every run is stored in collection\_runs with its status and the bypass method used (none, browser, proxy, captcha\_ocr, captcha\_service), so the admin dashboard shows the health of each source, solver spend per day, and repeated failures raise an admin alert.

**Risk.** Getting past a portal's protection can go against its terms of use and can get our IPs or proxies blocked. Each bypass method has an on/off switch per source in its config, so it can be turned off for one portal at once, and solver and proxy costs are watched in the [metrics](../metrics-and-alerts.md). Each portal is reviewed before its bypass is switched on.

```mermaid
flowchart TD
    F["Fetch page<br/>browser-like headers, session cookies,<br/>proxy from the source's pool"] --> C{"Response classifier<br/>status code, page text,<br/>expected table found?"}
    C -->|ok| OK["Parse tenders<br/>publish tender.collected"]
    C -->|rate_limited| RL["Wait for Retry-After or back off,<br/>lower this site's rate"]
    C -->|js_required| JS["Switch to BrowserCollector<br/>(headless browser)"]
    C -->|blocked| BL["New session through the<br/>next proxy in the pool"]
    C -->|captcha| CP["Solve: OCR for image CAPTCHAs,<br/>solver service for the rest"]
    C -->|layout_changed| LC["Alert admin to fix selectors,<br/>keep last good data"]
    RL --> F
    JS --> F
    BL --> F
    CP --> F
    BL -.->|"3 failures in a row"| CB["Circuit breaker: pause source,<br/>use a fallback source"]
    CP -.->|"3 failures in a row"| CB
    OK --> R["Record result in collection_runs<br/>(status and bypass method)"]
    LC --> R
    CB --> R
```

*Bot detection handling in the collector*

## Circuit Breaker

* After 5 failed runs in a row, whatever the failure, the source is paused: active is false, next\_run\_at is null, and breaker\_retry\_at (migration 007-collector-breaker-retry.sql) is set to 1 hour later.
* At breaker\_retry\_at the scheduler starts one test run. It is a normal run without the 2-minute retry, so a portal that still fails gets one try; it ends at the first request that is not ok.
* A good test run turns the source on again, with its tenders published and consecutive\_failures back to 0. A failed one doubles the pause: 1, 2, 4, 8, 16, then 24 hours at most.
* breaker\_retry\_at is null for a source an admin paused, so it is never tested. Pausing a source that the breaker already paused ends its test runs; turning it on lets it run again at its next scheduled time.

## Change Detection

Pages that have not changed are not processed again. We do not rely on ETag or Last-Modified headers: most government portals do not send them, or send values that change on every request. Instead the collector removes the parts of each tender row that change on every load, takes a SHA-256 hash of the cleaned row, and compares it with the hash stored for that source. Only new or changed rows are published as tender.collected. Detail pages and documents are compared by their own hashes in the [processor](processor.md#amendment-flow).

How it is built (`change-detection.ts`, table source\_row\_hashes, migration 006-collector-row-hashes.sql):

* The hash covers the row as the plugin read it: external id, title, organisation, closing date, detail URL and document URLs. Text has its spaces collapsed. URLs lose session ids (;jsessionid=, session, sid, PHPSESSID and similar), CSRF and token parameters, cache busters (_, t, ts, timestamp, nocache, rand) and the #fragment, and their parameters are sorted. Document URLs are sorted, so their order on the page does not matter.
* source\_row\_hashes keeps one row per (source\_id, external\_id) with the latest hash, first\_seen\_at and last\_seen\_at.
* In the same transaction as the run row, the run reads the stored hashes of the rows it found, publishes tender.collected only for rows with no hash or a different hash, and saves the hash of every row it found. collection\_runs.found\_count is every row seen; new\_count is the rows published.
* Runs that are not ok change no hashes, so the next good run still sees every change.
* Hashes of tenders the portal no longer lists are purged (see Purging Old Rows).

## Purging Old Rows

The first scheduler tick after a start, and then one tick a day, deletes old rows. If it fails, the error is logged and the next day's purge catches up; runs are not affected.

* **collection\_runs:** runs that started more than 30 days ago. The newest run and the newest good run of each source are always kept, because the admin API reads last\_run and last\_success\_at from them.
* **source\_row\_hashes:** tenders not seen for 30 days before the last good run of their source. The time is counted from that run and not from today, so a source that was paused or blocked for weeks does not publish every tender again when it comes back. A tender that is listed again after its hash was purged is published again.

## Per-site Rate Limit

One `SiteLimiter` (`src/shared/http/site-limiter.ts`) is created in server.ts and shared by every plugin and run, so all sources on one portal together send no more than one visitor would. A site is the host name of the requested URL.

* **One at a time.** Requests to one site wait for each other, in order, with a random 2-6 second gap after each one, also between runs and sources. Different sites do not wait for each other.
* **After rate\_limited** the site is on hold for its Retry-After time (at most 24 hours), or for 30 seconds, 1, 2, then 4 minutes when there is no Retry-After. The gap is doubled for each rate limit, up to 4 times the normal gap; every 10 good responses take back one level.
* **During a hold** a run waits if the hold is 5 minutes or shorter. For a longer hold it ends as rate\_limited without sending a request.
* **Next run.** A run that ends as rate\_limited with a known wait gets its next\_run\_at at the first scheduled time after that wait, so a held site does not collect failures that would open the circuit breaker.
* **Shutdown** ends every wait at once. A run that was still waiting is recorded as failed with "stopped by shutdown".
* The state is in memory: a restart forgets holds and gaps. With more than one collector process it must move to a shared store.

## Website Plugin Settings

The website plugin (`plugins/website.ts`) reads a source's settings (config\_json):

| Setting | Required | Meaning |
| :---- | :---- | :---- |
| list\_path | No (default /) | The tender list page: a path on base\_url, or a full URL |
| table\_selector | Yes | CSS selector of the tender table. If it is not on the page, the response is not ok |
| row\_selector | Yes | Rows inside the table. Rows without an external id or title (headers) are skipped |
| fields.external\_id, fields.title, fields.organisation | Yes | Field selectors, relative to the row |
| fields.closing\_at, fields.detail\_url, fields.document\_urls | No | Field selectors; document\_urls takes every match |
| next\_page\_selector | No | Field selector of the next-page link, for example a#linkNext@href |
| pages | No (default 1, at most 20) | How many list pages one run reads |

A field selector is "css" (the element's text, spaces collapsed), "css@attr" (an attribute) or "@attr" (an attribute of the row). Links are made absolute against the page URL. A tender seen on two pages of one run is kept once.

One run uses one browser-like session: browser user agent and headers, en-IN, cookies kept between pages, every request sent through the site limiter (Per-site Rate Limit above), 30-second timeout. If any page is not ok, the whole run takes that page's status and publishes nothing; the next run tries again. Settings that do not match the table above make the run layout\_changed with the reason in collection\_runs.error, without a request.

## api\_json Plugin Settings

The api\_json plugin (`plugins/api-json.ts`) reads a JSON list API. A path is keys and array indexes joined by dots, for example b\_bid\_number.0.

| Setting | Required | Meaning |
| :---- | :---- | :---- |
| endpoint | Yes | The list API: a path on base\_url, or a full URL |
| method | No (default GET) | GET sends params in the query, POST as a form |
| params | No | Parameters. {{page}} is the page number, {{name}} a value from session.values |
| user\_agent | No | Sent instead of the browser user agent, to say openly that this is an automated client |
| session.path | No | A page opened first, for its cookies |
| session.values | No | Values the API needs from that page, such as a form token: name and the text just before and after the value |
| items\_path | Yes | Path of the list in the answer. If there is no list there, the response is not ok |
| fields.external\_id | Yes | Path in the item. Items without an external id or title are skipped |
| fields.title | Yes | A path, or several: the first that is not empty |
| fields.organisation | Yes | A path, or several joined with ", " |
| fields.closing\_at | No | A path |
| fields.detail\_url, fields.document\_urls | No | A link with {{path}} parts, or { by, values }: one link per value of the field `by`. document\_urls is a list. A link with a missing part is left out |
| local\_times | No (default false) | The API marks IST times as UTC: the "Z" or offset is dropped and the clock time kept |
| pages | No (default 1, at most 20) | How many pages one run reads; it stops early at an empty page |

Requests, sessions, statuses and settings that are not valid work as in the website plugin. For the classifier, the list at items\_path takes the place of the tender table. If a page has items but none has an external id and a title, the run is layout\_changed.

**GeM** (bidplus.gem.gov.in) is read this way; the settings are in tests/fixtures/collector/portals/gem/settings.json. Its robots.txt does not forbid the list, and the list has no CAPTCHA. **Live runs are not reliable yet.** On 23 December 2026, from the development machine: curl got the page and the list; the plugin with the browser user agent got a JavaScript challenge (js\_required); with user\_agent set to an openly automated client it got the session page once in three runs, and every run ended with the connection closed by the server (error). The cause is not known. Before this source is switched on it needs a check from the server it will run on, or an agreed access from GeM. The list has 10 bids per page, newest first. Its times are IST marked as UTC, so local\_times is on. A reverse auction (GEM/2026/R/...) has its own number, so it is collected as a tender of its own next to its bid (GEM/2026/B/...).

**Classifier rules** (`plugins/classifier.ts`), in this order: no response is error; HTTP 429 is rate\_limited (Retry-After is read); 5xx is error; 403 is blocked; HTTP 200 with the table is ok, even if the page also has a CAPTCHA login box, which many portals show on every page; otherwise the page text decides: "too many requests" is rate\_limited, a CAPTCHA input or image is captcha, "checking your browser" or "enable JavaScript" is js\_required, "access denied" is blocked; any other page is layout\_changed.

## Tables and Build Status

sources and collection\_runs (migration 005-collector-sources.sql) and source\_row\_hashes (migration 006-collector-row-hashes.sql) belong to this module; see the data model in [architecture.md](../architecture.md).

Built so far:

* The admin source APIs (GET, POST, PATCH /admin/sources and GET /admin/sources/{id}/runs).
* The scheduler and run lifecycle described in Collection Runs and Retries. server.ts starts the scheduler after the queue and stops it before the queue. Each tick: frees runs older than 30 minutes, skips due sources that are still running (moves next\_run\_at, counts nivida\_collector\_runs\_skipped\_total), then claims due sources with FOR UPDATE SKIP LOCKED and starts their runs in the background. A run retries once after 2 minutes only for the classifier result error (timeout, connection error, HTTP 5xx, or a plugin that throws). The run row, the source update and one tender.collected job per tender are written in one transaction. On shutdown a waiting retry is cut short and the run is recorded with what it has.
* The plugin interface and registry (below), and the collector metrics runs, run duration, tenders found, last success, runs skipped and source paused.
* Change detection (see Change Detection above).
* The per-site rate limit (see Per-site Rate Limit above).
* The circuit breaker with its test runs (see Circuit Breaker above).
* The daily purge of old runs and row hashes (see Purging Old Rows above).
* The website plugin and the response classifier (Website Plugin Settings above), registered in server.ts. Tested on synthetic pages in tests/fixtures/collector/synthetic; tests on real saved portal pages (the Phase 2 exit criteria) are still to come. On 22 December 2026 the NIC (GePNIC) portals and CPPP did not return their tender lists to plain HTTP clients or to a headless browser from the development machine: the list URL answered "session expired" and the menu links had no targets. On 23 December 2026 the redesigned uktenders.gov.in showed its Active Tenders list in a normal browser only after a CAPTCHA. Those portals may need the BrowserCollector or a reviewed bypass.
* The api\_json plugin (api\_json Plugin Settings above), registered in server.ts and tested on a real saved GeM answer; live runs against GeM are not reliable yet (see there). GeM is the first of the 5 portals of the Phase 2 exit criteria.

Rules the code adds to the design:

* A source whose type has no registered plugin is released without a run and without a failure: a deploy gap is not the portal's fault.
* Turning a source on again (PATCH status active) sets consecutive\_failures back to 0, so the circuit breaker starts again.
* If an admin pauses a source while it runs, the run is still recorded and the source stays paused.
* tender.collected.closing\_at is the text the portal shows; the processor parses it.
* When the circuit breaker pauses a source, it is logged as a warning and nivida\_collector\_source\_paused becomes 1. The SourcePaused alert rule watches that gauge ([metrics and alerts](../metrics-and-alerts.md), [runbook](../runbooks/SourcePaused.md)).

Not built yet: the browser plugin, bot-detection bypasses (proxy pool, CAPTCHA solving, switching to the browser plugin), and the bypass and CAPTCHA metrics.

## Plugin Interface (code)

```ts
interface CollectorPlugin {
  type: SourceType;                         // "website" | "api_json" | "browser" | "rss"
  fetch(source: Source, since: Date): Promise<FetchResult>;
  health(source: Source): Promise<HealthStatus>;
}

interface FetchResult {
  status: RunStatus;                        // ok, rate_limited, js_required, blocked, captcha, ...
  tenders: RawTender[];
  retryAfterMs?: number;
}

// plugins/registry.ts
export const plugins = new Map<SourceType, CollectorPlugin>([["website", websiteCollector], ["api_json", apiJsonCollector]]);
```

websiteCollector reads CSS selectors (cheerio) from source.config\_json; apiJsonCollector reads JSON paths. A new portal of a known type needs only a new row in sources; a new type needs one new plugin registered in registry.ts.

## Related

* Admin endpoints for sources and runs: [API contracts](../api-contracts.md) (Admin)
* Collector metrics and alerts (runs, last success, blocked, layout changed): [metrics and alerts](../metrics-and-alerts.md)
