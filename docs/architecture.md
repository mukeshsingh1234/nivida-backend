# Nivida - Software Architecture Document

Target design: AI-based government tender recommendation platform

Mukesh Singh  \|  15 December 2026  \|  Version 2.3

## 1. Introduction

### 1.1 Problem Statement

Indian government tenders are spread across CPPP, GeM, the World Bank and more than twenty state e-procurement portals, each with its own layout. A business has to search all of them by hand every day. The title of a tender rarely says enough: the real requirements (work, location, value, eligibility, EMD, deadline) are inside PDF documents. Tenders are also amended after publication, and a missed corrigendum can make a bid invalid. Businesses need a system that finds the tenders that fit their business and keeps them informed of every change.

### 1.2 Purpose of This Document

This document describes the target architecture of Nivida, designed from the ground up. The current demo proved that tenders can be collected from portals; this design turns it into a product with three independent services (Collector, Tender Processor, Notifier), AI reading of tender documents, recommendations based on each business's own description, pluggable sources and alert channels, and a separate flow for tender amendments. Version 2.2 adds handling of password-protected documents (4.2), retry handling for events between services (11.2), detailed data models (10), extension to opportunities other than tenders (12), a scaling plan for each service (15) and a proof of concept plan (17). Version 2.3 adds the recommendation feedback loop (5.4).

### 1.3 Requirements

| ID | Requirement |
| :---- | :---- |
| FR-1 | Collect tenders from many source types (websites, JSON APIs, later RSS and email) on a schedule per source |
| FR-2 | Store every tender once; detect duplicates across sources |
| FR-3 | Download tender documents and use AI to extract key fields and a short summary |
| FR-4 | At sign-up the user describes the business in a free-text paragraph |
| FR-5 | Recommend tenders to each user from the paragraph, filters and feedback |
| FR-6 | Send alerts through the channels the user chooses (email, WhatsApp, later SMS and Telegram) |
| FR-7 | Detect amendments and corrigenda, keep versions, and tell the users concerned what changed |
| FR-8 | Handle password-protected and login-only documents safely, without cracking passwords or bypassing logins |
| FR-9 | Support other opportunity types later (grants, schemes, e-auctions, private RFPs) by configuration, not redesign |
| FR-10 | Every alert carries one-tap feedback (relevant / not relevant \+ reason); feedback improves that user's future recommendations |
| NFR-1 | Modularity: a new source type or alert channel is added as a plugin without changing other code |
| NFR-2 | Reliability: one failing portal or channel does not stop the others; failed work is retried |
| NFR-3 | Scalability: each service scales on its own by adding workers |
| NFR-4 | Timeliness: a matching user is alerted within 30 minutes of a tender being collected |
| NFR-5 | Security: user data and API keys protected; only needed personal data stored |
| NFR-6 | Respect source websites: rate limits and bot protection are detected and respected, never bypassed |
| NFR-7 | No lost or duplicate alerts: every alert ends delivered, on a fallback channel, or in a dead letter queue |
| NFR-8 | No lost or duplicate events between services: at-least-once delivery, idempotent consumers, dead letter streams |
| NFR-9 | Each service scales on its own load signal (queue lag, AI rate limit, CPU) between a set minimum and maximum |

## 2. Architecture Overview

Nivida uses an **Event-Driven, Service-Based Architecture**. The system is split into three independent services, each with one job. Services never call each other directly: they communicate through a **message queue** by publishing and consuming events. Inside the services two patterns are used:

* **Plugin (Strategy) pattern** for collectors and alert channels: every source type and every channel implements one common interface.

* **Pipeline (Pipe-and-Filter)** inside the Tender Processor: each tender passes through ordered stages.

![Figure 1: Target architecture - three services connected by a message queue](images/architecture-image1.png)

*Figure 1: Target architecture \- three services connected by a message queue*

| Component | Responsibility | Main technology |
| :---- | :---- | :---- |
| Collector Service | Fetch raw tenders from every configured source and publish tender.collected | Python workers, plugin per source type |
| Message queue | Carry events between services; keep them until processed; retry on failure | Redis Streams (later RabbitMQ / Kafka) |
| Tender Processor Service | Clean, de-duplicate, detect amendments, read documents with AI, create embeddings | Python workers, LLM API, embedding model |
| Matching & Recommendation | Compare tenders with business profiles and decide who gets what | PostgreSQL \+ pgvector |
| Notifier Service | Deliver alerts on each user's chosen channels, with retries and a delivery log | Python workers, plugin per channel |
| Web app \+ API | Onboarding, dashboard, recommended tenders, feedback, settings | React / Next.js \+ REST API |
| Storage | Structured data and vectors; original tender documents | PostgreSQL \+ pgvector; object storage (S3 compatible) |

**Why this style:** each service can fail, be deployed and be scaled without touching the others (for example, more processor workers when AI is slow). The queue absorbs bursts: if 500 tenders arrive at once they wait in the queue instead of overloading the processor. New source types and channels are added as plugins.

## 3. Collector Service

The Collector Service only fetches data. It does not clean, store or match tenders. Each source is a row of configuration in a source registry, and each source type is a plugin class that implements the Collector interface (Figure 2, left).

![Figure 2: Plugin design - collector types (left) and alert channels (right)](images/architecture-image2.png)

*Figure 2: Plugin design \- collector types (left) and alert channels (right)*

| Part | Design |
| :---- | :---- |
| Collector interface | fetch(since) returns a list of raw tenders; health() reports ok, down or blocked |
| Plugins | WebsiteCollector (HTML pages with CSS/XPath selectors and paging), ApiJsonCollector (JSON APIs with a field map); later RssCollector, EmailCollector |
| Source registry | Table sources: name, type, URL, settings (JSON), schedule, active flag. Adding a portal of a known type needs only a new row |
| Scheduler | Runs each source on its own schedule (busy portals every 10 minutes, quiet ones hourly) |
| Bot detection | Every response is classified (ok, rate limited, blocked, CAPTCHA, layout changed) and handled without bypassing protection \- see 3.1 |
| Output | Publishes one tender.collected event per raw tender; records every run in collection\_runs |

Example of a source configuration and the event it produces:

```
source:  { "name": "Uttarakhand eProcurement", "type": "website",
            "url": "https\://uktenders.gov.in", "schedule": "*/10 * * * *",
            "settings": { "list_selector": "#activeTenders tr", "pages": 3 } }

```
```
event tender.collected:
          { "source_id": 12, "external_id": "2026_UKPWD_123456_1",
            "title": "...", "organisation": "...", "closing_at": "2026-12-30T15:00",
            "detail_url": "...", "document_urls": ["...pdf"], "collected_at": "..." }
```

### 3.1 Handling Bot Detection

Many government portals protect themselves from automated traffic. A collector that assumes every response is a normal page will either save nothing or keep hammering a site that has blocked it. Nivida therefore treats bot detection as a normal outcome: the collector recognises it, reacts in a controlled way, and reports it. The guiding rule is that Nivida detects and respects a site's protection; it never tries to defeat it (no CAPTCHA-solving services, no rotating proxies to hide, no fake browser fingerprints).

**Step 1 \- Classify every response.** After each request a Response Classifier looks at the HTTP status code, the page text and whether the expected tender table is present, and gives the response one status:

| Status | How it is recognised | Action |
| :---- | :---- | :---- |
| ok | HTTP 200 and the tender table is found | Parse tenders and publish tender.collected |
| rate\_limited | HTTP 429, or a "too many requests" page | Wait for the Retry-After time, or back off (30 s, 1, 2, 4 min); lower this site's request rate |
| js\_required | Page is only a JavaScript loader or a "checking your browser" screen | Switch the source to the BrowserCollector plugin, which opens the page in a headless browser (Playwright) like a normal visitor |
| blocked | HTTP 403 or an "access denied" page | Circuit breaker: pause the source (1 h, then 6 h, then 24 h) instead of retrying; use a fallback source |
| captcha | A CAPTCHA form appears on the page | Do not bypass. Mark the source "needs attention", alert the admin, collect the same tenders from a fallback source |
| layout\_changed | HTTP 200 but the expected table or fields are missing | Alert the admin to update this source's selectors; keep the last good data |
| error | Timeout, DNS or connection failure | Retry up to 3 times with back-off, then record the failure |

**Step 2 \- Avoid being blocked (politeness).** Each source has its own rate limit (one request at a time, 2-3 seconds apart), a schedule that matches how busy it is, and an honest user agent with a contact email. robots.txt is respected. Pages that have not changed are not downloaded again (ETag / Last-Modified headers), which also cuts traffic.

**Step 3 \- Circuit breaker.** If a source fails with blocked or captcha three times in a row, the breaker opens and the source is paused. After the pause one test request is made; if it succeeds the source returns to normal, otherwise the pause doubles. This stops Nivida from making a block worse.

**Step 4 \- Legitimate alternatives.** Because collectors are plugins, a protected source can be served another way: an official API or RSS feed, the portal's own email subscription, or an aggregator such as CPPP that republishes the same tenders. For important portals Nivida can request API access or whitelisting from the authority.

**Step 5 \- Visibility.** Every run is stored in collection\_runs with its status, so the admin dashboard shows the health of each source, and repeated failures raise an admin alert.

![Figure 3: Bot detection handling in the Collector Service](images/architecture-image3.png)

*Figure 3: Bot detection handling in the Collector Service*

## 4. Tender Processor Service

The Tender Processor turns raw tenders into clean, understood and searchable tenders. It consumes tender.collected events and runs each tender through a pipeline (Figure 4).

![Figure 4: Activity diagram - Tender Processor pipeline](images/architecture-image4.png)

*Figure 4: Activity diagram \- Tender Processor pipeline*

| Stage | What it does | Output |
| :---- | :---- | :---- |
| 1\. Normalize | Clean text, convert dates and amounts to one format, map the organisation to a state | Normalized tender |
| 2\. Identify | Look up the tender by source \+ external ID, and by fingerprint across sources | New / existing |
| 3\. Amendment check | If it exists, compare tracked fields and document hashes; changes go to the amendment flow (Section 7\) | Change list or nothing |
| 4\. Download documents | Fetch PDFs / ZIPs, store them in object storage, record SHA-256 hash | Stored files |
| 5\. Extract text | Read text from PDFs; run OCR on scanned pages | Plain text |
| 6\. AI extraction | LLM reads the text and returns fields as JSON plus a 3-4 line summary | Fields \+ summary |
| 7\. Embedding | Turn title \+ summary \+ key fields into a vector | Tender vector |
| 8\. Save and publish | Save tender version 1, AI result and vector; publish tender.created | Event for matching |

### 4.1 AI Reading of Tender Documents

The LLM receives the important parts of the document (notice inviting tender, scope of work, eligibility, schedule) and must answer in a fixed JSON schema: work description, work type, location (state, district), estimated value, EMD, tender fee, eligibility (turnover, experience, registration class), important dates, and a summary in simple English. The answer is validated against the schema; missing or invalid fields are left empty instead of guessed. Results are cached by document hash, so the same document is never sent to the AI twice.

### 4.2 Password-Protected and Login-Only Documents

Some tender documents cannot be opened directly: the PDF or ZIP is encrypted with a password, or the portal shows a sign-in page instead of the file. If the processor assumed every file is readable, such a tender would block the pipeline or reach the AI as empty text and produce a wrong summary. Stage 4 (Download documents) therefore inspects every file before text extraction.

| Case | How it is detected | Handling |
| :---- | :---- | :---- |
| Readable | PDF opens without a password; ZIP entries are not encrypted | Normal flow: extract text, AI reading |
| Password published by the portal | File is encrypted and the tender notice or page states the password | Open the file with that password; the password is stored encrypted with the tender, never written to logs |
| Password not known | PDF encryption flag or encrypted ZIP entries, and no password in the notice | No guessing or cracking. Document marked protected; tender saved from listing data; AI summary built from the notice only and says documents must be downloaded from the portal |
| Login required | Response is an HTML sign-in page, or HTTP 401 / 403, instead of a file | No login bypass. Document marked login\_required; admin is told; an official API or feed is used if the portal offers one |
| Corrupt or unsupported file | File cannot be parsed, or format unknown | Marked failed after retries; admin sees it in the dashboard |

**Effect on users.** A protected tender is still recommended if the listing data matches the business. The tender card shows a "documents locked" badge, the fields that are known, and a direct link to the portal. Because the fields are incomplete, the AI-based score for such tenders relies more on title, organisation and location.

**Storage and status.** tender\_documents.protection\_status holds readable, protected, password\_supplied, login\_required or failed. Stored documents are encrypted at rest in object storage, and only the processor service account can read them. The admin dashboard shows the share of protected documents per portal, so sources with many locked files can be reviewed.

![Figure 5: Password-protected and login-only document handling](images/architecture-image5.png)

*Figure 5: Password-protected and login-only document handling*

## 5. Matching and Recommendation

### 5.1 Onboarding

At sign-up the user writes a paragraph about the business in their own words, for example: "We are a Class A civil contractor in Dehradun doing road and building work up to 5 crore." The user can also set hard filters (states, maximum value, work types) and choose alert channels. The paragraph is the main input for matching, so a user does not have to know category names.

### 5.2 Phase 1: Vector Embedding Matching

An embedding model converts text into a vector (a list of numbers) that captures its meaning. Texts with similar meaning get vectors that are close together, even when they use different words, so "road construction contractor" is close to "bituminous road work in Uttarkashi". Matching works in four steps:

1. When the profile is saved, the paragraph is embedded and stored in business\_profiles.

2. Every new tender is embedded from its title, AI summary and key fields.

3. pgvector finds the business profiles nearest to the tender vector using cosine similarity, with an HNSW index for speed.

4. Profiles above a similarity threshold that also pass the user's hard filters become matches.

![Figure 6: Sequence diagram - onboarding and matching a new tender](images/architecture-image6.png)

*Figure 6: Sequence diagram \- onboarding and matching a new tender*

### 5.3 Phase 2: Recommendation Algorithm

Similarity alone is not enough, so Phase 2 ranks matches with a combined score. Hard filters (state, value limit, deadline not passed, eligibility) remove unsuitable tenders first. The rest are scored:

```
final score = 0.55 x similarity            (profile vector vs tender vector)
            + 0.20 x rule fit              (work type, location, value range)
            + 0.15 x feedback affinity     (similar to tenders the user saved or opened)
            + 0.10 x freshness             (newer and more days left to bid)
            - penalty for similar tenders the user marked "not relevant"
```

Feedback (open, save, "not relevant") is stored for every match, and the weights are tuned from it; later a learning-to-rank model can replace the fixed weights. For each recommendation the LLM writes one line explaining why it fits the business. Quality is measured with the save rate, the open rate and precision of the top 10 recommendations.

### 5.4 Recommendation Feedback Loop

Every alert asks the user whether the tender was useful, and the answer changes what that user receives next. The loop closes within minutes: feedback given on one alert already affects the ranking of the next tender.

**1\. Feedback in the alert.** Each alert has two actions: Relevant and Not relevant. In email they are links; in WhatsApp they are quick-reply buttons of the approved template; in the dashboard they are buttons on the tender card. After Not relevant the user can pick a reason in one tap:

| Reason | What the system learns |
| :---- | :---- |
| Wrong type of work | Lower similar work types for this user |
| Wrong location | Lower that state or district; suggest changing the location filter |
| Value too high / too low | Narrow the value range used for ranking; suggest changing the filter |
| Not eligible | Remember the eligibility gap (turnover, class, experience) and lower similar tenders |
| Already knew / duplicate | No penalty on the content; check the duplicate detection |

**2\. One tap, no login.** Email links carry a signed token (HMAC of user, tender, notification and action, valid 30 days), so one tap records feedback without signing in and the token cannot be changed to act for another user. A repeated tap updates the same feedback instead of adding a new one.

**3\. Implicit signals.** Opening the tender, saving it, or downloading documents count as weak positive signals; an alert ignored for 7 days counts as a weak negative. Explicit feedback always weighs more than implicit signals.

**4\. Storage and event.** Feedback is stored in the feedback table with user, tender, notification, channel, signal, reason and time, and the API publishes feedback.received. The Matching module consumes it.

**5\. How the recommendation improves.** Three things are updated for the user:

* **Feedback statistics:** counts of relevant and not relevant by work type, state, organisation and value band, with older feedback losing weight (half-life 60 days). These drive the feedback affinity and penalty terms of the score in 5.3.

* **Profile vector:** the vector is moved towards tenders marked relevant and away from tenders marked not relevant (Rocchio update): new \= normalize(original \+ 0.3 x average of relevant \- 0.15 x average of not relevant). It is always computed from the original paragraph vector, so the profile cannot drift away from what the business wrote.

* **Personal threshold:** if most alerts are marked not relevant, the user's match threshold rises so fewer, better alerts are sent; if most are relevant, it can relax slightly.

**6\. Safeguards.** Changes start only after 5 explicit feedbacks, each update is limited in size, and filter changes (location, value) are only suggested to the user, never applied silently. The user can reset learning from settings.

**7\. Measuring it.** Per user and overall: feedback rate, relevant rate of alerts, and top-10 precision, tracked weekly. A drop in the relevant rate after a change to weights or models shows a problem. When enough feedback exists, it becomes the training data for a learning-to-rank model.

![Figure 7: Recommendation feedback loop](images/architecture-image7.png)

*Figure 7: Recommendation feedback loop*

## 6. Notifier Service

The Notifier consumes match.found and tender.amended events and delivers alerts. Each channel is a plugin that implements the AlertChannel interface (Figure 2, right), so a new channel such as SMS or Telegram is one new class plus configuration.

| Part | Design |
| :---- | :---- |
| AlertChannel interface | send(user, message) returns a delivery result; supports(user) checks the user has that channel set up |
| Plugins | EmailChannel (SMTP or Amazon SES), WhatsAppChannel (WhatsApp Business API with pre-approved templates); later SmsChannel, TelegramChannel |
| User preferences | Each user picks channels and timing: instant alerts or a daily digest |
| Templates | One template per channel and event type (new tender, amendment, cancellation) |
| No duplicates | A unique key (user, tender, channel, event) stops the same alert being sent twice |
| Reliability | Retries with exponential back-off, fallback channel and dead letter queue \- see 6.1 |
| Delivery log | Every message is stored in notifications with status: queued, sent, delivered, failed |

### 6.1 Alert Retry Mechanism

Sending an alert can fail: the email server times out, the WhatsApp API returns an error, the provider's rate limit is reached, or the user's address is wrong. The retry mechanism makes sure every alert ends in a known state: delivered, sent on another channel, or placed in a dead letter queue for the admin. No alert is lost silently and no alert is sent twice.

**1\. Classify the error.** Temporary and permanent errors are handled differently:

| Type | Examples | Handling |
| :---- | :---- | :---- |
| Temporary | Network timeout, provider 5xx error, HTTP 429 rate limit | Retry later with exponential back-off |
| Permanent | Invalid email or phone number, user blocked the sender, WhatsApp template rejected | No retry: mark the address invalid, disable that channel, show a message in the user's app, try another channel |

**2\. Exponential back-off with jitter.** Each retry waits longer than the last, so a provider that is down is not flooded. A small random delay (jitter, up to 20 percent) is added so that thousands of failed alerts do not all retry in the same second.

| Attempt | 1 | 2 | 3 | 4 | 5 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Wait before attempt | immediately | 1 minute | 5 minutes | 30 minutes | 2 hours |

**3\. Limits.** At most 5 attempts per channel. Retries also stop when the tender's closing date has passed, because a late alert is no longer useful.

**4\. Fallback channel.** If all attempts on one channel fail, or the error is permanent, the alert is sent on the user's next channel (for example WhatsApp, then email).

**5\. Dead letter queue (DLQ).** If no channel works, the alert moves to a dead letter queue. The admin sees it in the dashboard with the error and can resend it after fixing the cause.

**6\. No duplicates (idempotency).** Every alert has a unique key: user \+ tender \+ channel \+ event (new or amendment number). Before sending, the notifier checks the key, so a retry or a restarted worker never sends the same alert twice.

**7\. Status tracking.** Each row in notifications moves through queued \-\> sending \-\> sent \-\> delivered, or retrying \-\> failed \-\> dead. The table stores attempts, next\_retry\_at and last\_error. Email and WhatsApp providers report delivery through webhooks, which update the status to delivered.

**8\. How it runs.** A failed alert is written back with next\_retry\_at; a retry worker picks up alerts whose time has come. Redis Streams keeps unacknowledged messages, so if a worker crashes the alert is picked up again instead of being lost.

**9\. Monitoring.** If a channel's failure rate goes above 10 percent in an hour, or the dead letter queue grows, the admin is alerted.

![Figure 8: Alert retry mechanism](images/architecture-image8.png)

*Figure 8: Alert retry mechanism*

## 7. Tender Amendment Flow

An amendment (corrigendum) is a change to a tender after it is published: a new closing date, changed value or EMD, a new or replaced document, or a cancellation. It is handled by its own flow so that it is never treated as a new tender (which would send duplicate alerts) and never missed (which would leave users with wrong dates).

1. Detect: the collector brings a tender whose source and external ID already exist, or a corrigendum link appears on the tender page.

2. Compare: the processor compares tracked fields (closing date, opening date, value, EMD, status) and the SHA-256 hash of every document with the latest version.

3. Explain: if anything changed, the LLM reads the old and new values or the corrigendum PDF and writes a short note, for example "Last date extended from 10 Jan to 20 Jan; EMD reduced to 1.5 lakh".

4. Version: a new row in tender\_versions stores the version number, the change list and the AI note; the tender points to its latest version. History is never overwritten.

5. Re-match: if the scope or value changed, the tender is embedded and matched again.

6. Notify: tender.amended goes only to users who were sent, saved or matched this tender, not to everyone.

7. Cancel: a cancellation notice moves the tender to Cancelled and interested users are told.

![Figure 9: Sequence diagram - tender amendment](images/architecture-image9.png)

*Figure 9: Sequence diagram \- tender amendment*

![Figure 10: State diagram - tender lifecycle](images/architecture-image10.png)

*Figure 10: State diagram \- tender lifecycle*

## 8. Domains (Domain Driven Design)

| Bounded context | Type | Aggregates / entities | Owned by |
| :---- | :---- | :---- | :---- |
| Tender Sourcing | Supporting | Source, Collector plugin, Collection run, Raw tender | Collector Service |
| Tender Intelligence | Core | Tender (aggregate root) with Versions, Documents, AI summary, Vector | Tender Processor Service |
| Matching & Recommendation | Core | Business profile, Profile vector, Match, Feedback | Matching module |
| Notification | Supporting | Notification, Channel plugin, Template | Notifier Service |
| Identity & Accounts | Generic | User / Organisation, Alert channel preference | Web app \+ API |

![Figure 11: Bounded contexts and the events between them](images/architecture-image11.png)

*Figure 11: Bounded contexts and the events between them*

## 9. Use Cases

![Figure 12: Use case diagram](images/architecture-image12.png)

*Figure 12: Use case diagram*

| ID | Use case | Actor | Description |
| :---- | :---- | :---- | :---- |
| UC-01 | Sign up and describe business | Business user | Write the business paragraph, set filters, choose channels |
| UC-02 | View recommended tenders | Business user | Ranked list with AI summary and the reason it fits |
| UC-03 | Give feedback | Business user | Relevant / not relevant from the alert or dashboard, with a reason; improves that user's future alerts |
| UC-04 | Receive alerts | Business user | New tenders and amendments on email or WhatsApp |
| UC-05 | Add or configure a source | Admin | Add a registry row with type, URL, settings and schedule |
| UC-06 | Monitor collectors and AI | Admin | See failing sources, queue length, AI errors and costs |
| UC-07 | Collect, process, match | Scheduler | Automatic pipeline from source to recommendation |
| UC-08 | Detect amendment | Scheduler | Version the change and alert the concerned users |

## 10. Data Model

PostgreSQL holds all structured data, and the pgvector extension stores the tender and profile vectors in the same database. Original documents are kept in object storage; only their path, hash, protection status and extracted text are in the database. All times are stored in UTC (TIMESTAMPTZ) and shown in IST. Primary keys are BIGINT identities; event IDs are UUIDs.

![Figure 13: Entity relationship diagram](images/architecture-image13.png)

*Figure 13: Entity relationship diagram*

### 10.1 Main Tables

**sources** \- one row per configured source.

| Column | Type | Null | Key / rule | Meaning |
| :---- | :---- | :---- | :---- | :---- |
| id | BIGINT | No | PK | Source ID |
| name | VARCHAR(120) | No | Unique | For example "Uttarakhand eProcurement" |
| type | source\_type enum | No |  | website, api\_json, rss, browser |
| config\_json | JSONB | No |  | URL, selectors or JSON paths, rate limit, user agent |
| schedule | VARCHAR(50) | No |  | Cron expression, for example every 30 minutes |
| active | BOOLEAN | No | default true | Paused sources are skipped; circuit breaker sets false |

**tenders** \- one row per tender (or other opportunity, see Section 12), whatever the number of versions.

| Column | Type | Null | Key / rule | Meaning |
| :---- | :---- | :---- | :---- | :---- |
| id | BIGINT | No | PK | Tender ID |
| source\_id | BIGINT | No | FK sources | Where it was first found |
| external\_id | VARCHAR(120) | No | Unique (source\_id, external\_id) | The portal's own tender ID |
| type | opportunity\_type enum | No | default tender | tender, grant, auction, rfp |
| fingerprint | CHAR(64) | No | Index | Hash of normalized title \+ organisation \+ value, finds duplicates across sources |
| title, organisation | TEXT | No |  | As published |
| state, district | VARCHAR(60) | Yes | Index (state) | Location of the work |
| value\_inr, emd\_inr | NUMERIC(16,2) | Yes |  | Estimated value and EMD |
| published\_at, closing\_at | TIMESTAMPTZ | Yes | Index (closing\_at) | Key dates |
| status | tender\_status enum | No | Index | open, amended, closed, cancelled, awarded |
| current\_version | INT | No | default 1 | Latest version number |
| created\_at, updated\_at | TIMESTAMPTZ | No |  | Audit times |

| Table | Main columns (type) | Keys and indexes |
| :---- | :---- | :---- |
| collection\_runs | started\_at, finished\_at (TIMESTAMPTZ), status (run\_status), found\_count, new\_count (INT), http\_status (INT), error (TEXT) | PK id; FK source\_id; index (source\_id, started\_at) |
| tender\_versions | version\_no (INT), changes\_json (JSONB), ai\_change\_note (TEXT), created\_at | PK id; FK tender\_id; unique (tender\_id, version\_no) |
| tender\_documents | url (TEXT), storage\_path (TEXT), sha256 (CHAR 64), size\_bytes (BIGINT), protection\_status (enum), extracted\_text (TEXT) | PK id; FK version\_id; index sha256 (AI cache) |
| tender\_ai | summary (TEXT), fields\_json (JSONB, schema in 10.3), model (VARCHAR), embedding (VECTOR 1536\) | PK \= FK tender\_id; HNSW index on embedding |
| users | name (VARCHAR), email (CITEXT), phone (VARCHAR 15), role (user / admin), created\_at | PK id; unique email; unique phone |
| otp\_codes | code\_hash (bcrypt), expires\_at, failed\_attempts (INT), locked\_until (TIMESTAMPTZ), created\_at | PK email (CITEXT); one row per email, deleted after a successful login |
| business\_profiles | description (TEXT), base\_embedding and embedding (VECTOR 1536, original and feedback-adjusted), match\_threshold (REAL), feedback\_stats (JSONB), states (TEXT\[\]), min\_value, max\_value (NUMERIC), types (opportunity\_type\[\]) | PK id; FK user\_id; HNSW index on embedding |
| matches | score (REAL 0-1), reason (TEXT), created\_at | PK id; FK user\_id, tender\_id; unique (user\_id, tender\_id) |
| feedback | signal (relevant / not\_relevant / opened / saved / ignored), reason (feedback\_reason), channel (email / whatsapp / web), created\_at, updated\_at | PK id; FK user\_id, tender\_id, match\_id, notification\_id; unique (user\_id, tender\_id, signal) |
| alert\_channels | type (channel\_type), address (VARCHAR), verified, enabled (BOOLEAN) | PK id; FK user\_id; unique (user\_id, type) |
| notifications | kind (new / amendment), status (notification\_status), attempts (INT), next\_retry\_at (TIMESTAMPTZ), last\_error (TEXT), idempotency\_key (CHAR 64\) | PK id; FK user\_id, channel\_id, tender\_id; unique idempotency\_key; index (status, next\_retry\_at) |
| outbox | event\_id (UUID), event\_type (VARCHAR), payload\_json (JSONB), created\_at, published\_at (TIMESTAMPTZ, null until sent) | PK id; index on unsent rows (published\_at IS NULL) |
| processed\_events | event\_id (UUID), consumer (VARCHAR), processed\_at | PK (event\_id, consumer) |
| event\_dlq | event\_id, stream, payload\_json, error, delivery\_count, failed\_at | PK id; admin can replay |

### 10.2 Enumerations

| Enum | Values |
| :---- | :---- |
| source\_type | website, api\_json, rss, browser |
| opportunity\_type | tender, grant, auction, rfp (more added by configuration) |
| tender\_status | open, amended, closed, cancelled, awarded |
| run\_status | ok, rate\_limited, js\_required, blocked, captcha, layout\_changed, error |
| protection\_status | readable, protected, password\_supplied, login\_required, failed |
| channel\_type | email, whatsapp, sms, telegram |
| feedback\_reason | wrong\_work\_type, wrong\_location, value\_mismatch, not\_eligible, duplicate |
| notification\_status | queued, sending, sent, delivered, retrying, failed, dead |

### 10.3 AI Extraction Model

The LLM must return this JSON shape. It is validated with a schema (Pydantic); unknown or invalid values are set to null rather than guessed, and every field has a confidence value so low-confidence fields can be shown with a warning.

```
{
  "work_description": "string",          "work_type": "works | goods | services | consultancy",
  "location": { "state": "string", "district": "string | null" },
  "estimated_value_inr": "number | null", "emd_inr": "number | null", "tender_fee_inr": "number | null",
  "eligibility": { "min_turnover_inr": "number | null", "experience_years": "number | null",
                   "registration_class": "string | null", "similar_work": "string | null" },
  "dates": { "bid_submission_end": "ISO date-time", "bid_opening": "ISO date-time | null",
             "pre_bid_meeting": "ISO date-time | null" },
  "documents_locked": "boolean",
  "summary": "3-4 lines in simple English",
  "confidence": { "<field>": "0.0 - 1.0" }
}
```

### 10.4 Indexes and Retention

* B-tree indexes on tenders (status, closing\_at), (state), fingerprint; notifications (status, next\_retry\_at).

* HNSW indexes on tender\_ai.embedding and business\_profiles.embedding for fast nearest-neighbour search.

* Closed tenders older than 2 years move to an archive table; document files are deleted 90 days after closing while extracted text is kept; processed\_events older than 30 days are purged.

## 11. Events Between Services

### 11.1 Event Model

Every event uses the same envelope, so any consumer can check, de-duplicate and trace it. The payload is versioned: a new optional field keeps the version; a breaking change creates a new version and consumers support both during the change-over.

```
{
  "event_id": "7f3c1a2e-...-uuid",       // unique; used for idempotency
  "event_type": "tender.created",
  "version": 1,                            // payload schema version
  "occurred_at": "2026-12-15T10:30:00Z",
  "producer": "tender-processor",
  "correlation_id": "run-2026-12-15-0042", // follows one tender through all services
  "payload": { "tender_id": 9812, "version_no": 1 }
}
```

| Event | Producer | Consumer | Payload |
| :---- | :---- | :---- | :---- |
| tender.collected | Collector | Tender Processor | source\_id, external\_id, raw fields, document URLs |
| tender.created | Tender Processor | Matching | tender\_id, version\_no |
| tender.amended | Tender Processor | Matching, Notifier | tender\_id, version\_no, change list, AI note |
| match.found | Matching | Notifier | user\_id, tender\_id, score, reason |
| feedback.received | Web API | Matching | user\_id, tender\_id, signal, reason |
| notification.failed | Notifier | Admin monitoring | notification\_id, channel, error |

### 11.2 Event Retry Handling

Alerts have their own retry mechanism (6.1), but the events between services can fail too: a processor worker can crash while reading a PDF, the AI API can be down, or the database can be briefly unavailable. The system gives at-least-once delivery: no event is lost, an event may arrive more than once, and consumers are written so that a repeat has no effect.

**1\. Publish safely (outbox pattern).** A service never writes to the database and to the queue as two separate steps, because a crash between them would save a tender without telling anyone. It writes the change and an outbox row in one database transaction. A small outbox publisher reads unsent rows, adds them to the Redis stream (XADD) and sets published\_at.

**2\. Acknowledge only after success.** Consumers read with consumer groups (XREADGROUP). An event is acknowledged (XACK) only after its work is committed. If the worker crashes, the event stays in the stream's pending list.

**3\. Reclaim and retry with back-off.** A recovery job checks pending events (XPENDING). Events idle longer than their back-off time (30 seconds, 2 minutes, 10 minutes, 1 hour) are claimed by a healthy worker (XAUTOCLAIM) and retried. Redis counts each delivery.

**4\. Temporary and permanent errors.** Timeouts, AI rate limits and database errors are temporary and retried. A message that fails schema validation or refers to data that does not exist is a poison message: retrying cannot fix it, so it goes straight to the dead letter stream and never blocks the queue.

**5\. Dead letter stream.** After 5 deliveries the event is moved to a dead letter stream named after its stream (for example tender.collected.dlq) and to the event\_dlq table, with the last error. The admin dashboard lists them; after fixing the cause the admin can replay one or all.

**6\. Idempotent consumers.** Each consumer records event\_id in processed\_events in the same transaction as its work. A repeated event is acknowledged and skipped. Database rules add a second guard: unique (source\_id, external\_id) for tenders, unique (user\_id, tender\_id) for matches, and the notification idempotency key.

**7\. Ordering.** Events for one tender carry its version number; a consumer ignores an amendment older than the version it already has, so a late retry cannot overwrite newer data.

**8\. Monitoring.** Per stream: length, pending count, oldest pending age and dead letter count. An alert is raised when the oldest pending event is older than 15 minutes or the dead letter stream grows.

![Figure 14: Event retry handling with outbox, pending list and dead letter stream](images/architecture-image14.png)

*Figure 14: Event retry handling with outbox, pending list and dead letter stream*

## 12. Beyond Tenders: Opportunity Types

The pipeline is not specific to tenders: collect a notice, read its documents with AI, match it with a business description, alert and track changes. The same steps fit other opportunities a business looks for:

| Opportunity type | Examples | What changes |
| :---- | :---- | :---- |
| Government tenders (Phase 1\) | CPPP, GeM, state e-procurement portals | Current design |
| Grants and schemes | MSME and startup schemes, subsidies, state industrial policies | New sources; AI schema with benefit, eligibility, deadline |
| E-auctions | Government and bank auctions of property, vehicles, scrap | AI schema with reserve price, inspection date, location |
| Private RFPs | Company and PSU requests for proposal | New sources (website, email); same schema as tenders |
| Tender results | Award of contract notices | Linked to the original tender; used for market insight |

**How the design supports it.** The tenders table works as a general opportunities table with a type column. Fields common to all types (title, organisation, location, value, dates, status) are columns; type-specific fields are in tender\_ai.fields\_json, validated against an AI extraction schema registered per type. Collectors and alert channels are already plugins, and business profiles store the types a user wants. Adding a type means: register its schema and prompt, add its sources, and enable it in the web app filters. The matching, amendment, notifier and retry parts do not change.

Phase 1 delivers tenders only. Other types are added after the tender product is proven, starting with grants and schemes, which have the closest audience.

## 13. Technology Choices

| Area | Choice | Reason |
| :---- | :---- | :---- |
| Services | Python 3.12 workers | Good scraping, PDF and AI libraries; same language as the current code |
| Queue | Redis Streams | Simple, fast, consumer groups and retries; move to RabbitMQ or Kafka at large scale |
| Database | PostgreSQL \+ pgvector | Relational data and vector search in one database |
| Document storage | S3-compatible object storage | Cheap storage for large PDFs and ZIPs |
| Text extraction | pdfplumber / PyMuPDF, Tesseract OCR | Text PDFs and scanned PDFs |
| AI | LLM API (for example Claude or GPT) \+ embedding model | Field extraction, summaries, change notes, embeddings |
| Alerts | Amazon SES / SMTP, WhatsApp Business API | Reliable email; WhatsApp needs approved templates |
| Web | React / Next.js \+ REST API | Onboarding, dashboard, feedback |
| Deployment | Docker Compose on one VPS at start; Kubernetes \+ KEDA when load grows | Each service runs and scales as its own container (Section 15\) |

## 14. Data Volume and Resources

Estimates assume all sources are working and about 1,000 new tenders a day; they should be checked against real logs.

| Item | Per day | Per year | Note |
| :---- | :---- | :---- | :---- |
| Portal pages fetched | about 3,500 requests, 310 MB | about 110 GB transfer | From the current collector design |
| New tenders | about 1,000 | about 365,000 | Estimated |
| Tender documents | about 3 GB (3 MB per tender) | about 1 TB if all kept | Keep files 90 days after closing; keep extracted text |
| LLM input | about 15 million tokens | about 5.5 billion tokens | About 15,000 tokens per tender; send key sections only |
| Vectors | about 6 MB | about 2.2 GB | 1,536 dimensions x 4 bytes per tender |
| Database rows (excl. vectors) | about 1-2 MB | about 0.5 GB | Tenders, versions, matches, notifications |

A single tender takes about 10-30 seconds of AI time, so about 1,000 tenders a day need only 2-4 processor workers. Starting resources: 2 vCPU and 4 GB RAM for the services and PostgreSQL, 50 GB SSD, and object storage for documents. The LLM API is the main running cost; it is controlled by sending only key sections and caching by document hash.

## 15. Scaling Each Service

Each service scales on its own, based on its own load signal. Workers are stateless (all state is in PostgreSQL, Redis and object storage), so any worker can be stopped or added at any time. Services run as containers on Kubernetes; KEDA adds or removes workers from Redis stream lag, and the Horizontal Pod Autoscaler uses CPU for the web API. Every service has a minimum (so it is always ready) and a maximum (so a burst cannot exhaust the database or an API limit).

| Service | Load signal | Scale rule (start values) | Limits and notes |
| :---- | :---- | :---- | :---- |
| Collector | Number of due source jobs; run time | 1-4 workers; \+1 when more than 20 jobs are waiting | Per-site rate limit is shared through Redis, so more workers never means more requests to one portal |
| BrowserCollector | JavaScript-only sources due | 0-2 workers; scale to zero when idle | Headless browser needs about 1 GB RAM per worker |
| Tender Processor (parse) | Lag on tender.collected | 1-6 workers; \+1 per 100 pending events | Light CPU work |
| AI extraction | Lag on the AI step; AI tokens per minute | 1-8 workers; capped by the provider's rate limit | A shared token bucket keeps calls under the limit; extra work waits in the queue; cache by document hash |
| Matching | Lag on tender.created / amended | 1-3 workers | pgvector HNSW search takes milliseconds; read replica when search load grows |
| Notifier | Lag on match.found; retry queue size | 1-4 workers per channel | Bounded by provider limits (for example Google Workspace Gmail: 2,000 messages a day per user); larger volume moves to Amazon SES |
| Web app \+ API | CPU above 60 percent; request rate | 2-6 copies behind a load balancer | Stateless; sessions in cookies |
| PostgreSQL | Connections, CPU, query time | Vertical first; then one read replica | PgBouncer pools connections from all workers |
| Redis | Memory, stream length | Single node with persistence; then replica | Streams trimmed (MAXLEN) after acknowledgement |

**Traffic patterns.** Load is not even: portals publish most tenders on working days between 10 am and 6 pm, and the end of the financial year (January to March) is busier. The queue absorbs peaks; autoscaling clears the backlog within the 30-minute alert target (NFR-4). At night the collectors and AI workers scale down to their minimum.

**Back-pressure.** If the AI provider is slow or down, events wait in the stream instead of failing, and the collector keeps working. If lag passes 2,000 events, the admin is alerted and low-priority work (re-embedding old tenders) is paused.

## 16. Security and Privacy

* Login with email code or Google; sessions in HttpOnly cookies; admin pages need an admin role.

* API keys (LLM, WhatsApp, email) kept in a secrets store or environment variables, never in code.

* Only business description, contact details and preferences are stored; users can delete their account and data.

* Collectors respect each portal's rate limits and do not bypass CAPTCHAs, logins or document passwords.

* Documents in object storage are encrypted at rest; passwords published in tender notices are stored encrypted and never logged.

* Every service logs errors centrally; queue length and failure rates are monitored.

## 17. Proof of Concept Plan

**Status:** the existing demo proves only collection from portals and email alerts. The new parts of this design have not yet been tested. Before full development, a proof of concept (POC) will test the riskiest assumptions on real data. Results will be added to this section when the POC is done.

| \# | What is tested | How | Success criteria |
| :---- | :---- | :---- | :---- |
| 1 | AI extraction accuracy | 30 real tender PDFs from 5 portals; compare AI fields with fields checked by hand | At least 90 percent of key fields (value, EMD, dates, location) correct |
| 2 | Embedding recommendations | 10 business paragraphs and 200 tenders; a person marks which tenders fit | At least 7 of the top 10 recommendations relevant |
| 3 | Portal access survey | Run the classifier on every planned portal for one week | Known status (ok, rate limited, JavaScript, CAPTCHA, blocked) for every portal |
| 4 | Protected documents | Inspect documents of 500 tenders | Measured share of protected and login-only documents per portal |
| 5 | Event reliability | Kill workers during processing; replay duplicate events | No lost events, no duplicate tenders or alerts |
| 6 | Cost and speed | Measure AI tokens and time per tender | Cost per tender and per month within budget; under 30 seconds per tender |

| Result | Value |
| :---- | :---- |
| AI extraction accuracy | To be measured |
| Top-10 relevance | To be measured |
| Portals with bot protection | To be measured |
| Protected documents | To be measured |
| AI cost per tender | To be measured |

## 18. Implementation Phases

| Phase | Deliverable |
| :---- | :---- |
| 0 | Proof of concept (Section 17); update this design with the results |
| 1 | Split the demo into Collector, Processor and Notifier services with Redis Streams; plugin interfaces for collectors and channels |
| 2 | PostgreSQL \+ pgvector; onboarding paragraph; embedding matching (Phase 1 of recommendation) |
| 3 | Document download, text extraction and AI field extraction and summary |
| 4 | Amendment flow with versions; WhatsApp channel |
| 5 | Feedback capture and the combined recommendation score (Phase 2\) |
