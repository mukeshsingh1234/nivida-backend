# Nivida - High Level Design

Target design: AI-based government tender recommendation platform

Mukesh Singh  |  21 December 2026  |  Version 2.7

## Introduction

### Problem Statement

Indian government tenders are spread across CPPP, GeM, the World Bank and more than twenty state e-procurement portals, each with its own layout. A business has to search all of them by hand every day. The title of a tender rarely says enough: the real requirements (work, location, value, eligibility, EMD, deadline) are inside PDF documents. Tenders are also amended after publication, and a missed corrigendum can make a bid invalid. Businesses need a system that finds the tenders that fit their business and keeps them informed of every change.

### Purpose of This Document

This is the root design document of Nivida. It describes the whole system at a high level: what it must do, how it is split into modules, how the modules talk, the data model, technology, scaling, security and the proof of concept plan. Each module has its own detailed document in [modules/](modules/), and the way the code is organised is in [backend-lld.md](backend-lld.md). The frontend has its own design in the nivida-frontend repository.

### Requirements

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
| NFR-3 | Scalability: each module can be scaled or moved to its own service without changing the others |
| NFR-4 | Timeliness: a matching user is alerted within 30 minutes of a tender being collected |
| NFR-5 | Security: user data and API keys protected; only needed personal data stored |
| NFR-6 | Keep collecting when portals protect themselves: rate limits, JavaScript checks, CAPTCHAs and IP blocks are detected and worked around, while never sending more load than a normal visitor would |
| NFR-7 | No lost or duplicate alerts: every alert ends delivered, on a fallback channel, or in a dead letter queue |
| NFR-8 | No lost or duplicate events between modules: at-least-once delivery, idempotent job handlers, dead letter queue |
| NFR-9 | Each module is watched on its own load signal (queue lag, AI rate limit, CPU), so we know when it needs more capacity |

## Architecture Overview

Nivida is an **event-driven modular monolith**. All backend code runs in one Node.js process (the nivida-backend repository), split into five modules, each with one job: collector, processor, matcher, notifier and accounts. Modules never reach into each other's code or tables. They talk by publishing and consuming jobs through a **Queue interface**. Today the queue is a table in PostgreSQL (queue_jobs) read by an in-process dispatcher; because modules only see the interface, it can later be replaced by Redis Streams and any module can be moved to its own service without changing the others. Two more patterns are used inside the modules:

* **Plugin (Strategy) pattern** for collectors and alert channels: every source type and every channel implements one common interface.

* **Pipeline (Pipe-and-Filter)** inside the processor: each tender passes through ordered stages.

```mermaid
flowchart TB
    SRC["Tender sources<br/>government websites, JSON APIs, later RSS and email"]
    subgraph APP["nivida-backend: one Node.js process (modular monolith)"]
        subgraph TP["Scales with the number of tenders"]
            COL["collector<br/>website, api_json, browser plugins"]
            Q1[["Queue: tender.collected"]]
            PRO["processor<br/>normalize, dedupe, amendment check,<br/>documents, text, AI fields, embedding"]
        end
        Q2[["Queue: tender.created, tender.amended"]]
        subgraph UP["Scales with the number of users"]
            MAT["matcher<br/>profile vector vs tender vector,<br/>filters, score, feedback"]
            Q3[["Queue: match.found"]]
            NOT["notifier<br/>email, WhatsApp plugins, retries"]
        end
        ACC["accounts<br/>OTP login, profile, channels"]
        API["REST API /api/v1"]
    end
    AI["AI services<br/>LLM API + embedding model"]
    OBJ["Object storage<br/>tender PDFs and ZIPs"]
    DB[("PostgreSQL + pgvector<br/>tenders, versions, profiles,<br/>vectors, matches, queue_jobs")]
    WEB["nivida-frontend<br/>web app"]
    USR["Business users"]

    SRC --> COL --> Q1 --> PRO --> Q2 --> MAT --> Q3 --> NOT --> USR
    PRO <--> AI
    PRO --> OBJ
    PRO <--> DB
    MAT <--> DB
    API <--> DB
    WEB <--> API
    USR <--> WEB
```

*Target architecture: five modules in one process, connected by a queue*

**Two scale planes.** The collector and processor do work per tender, so their load grows with the number of tenders and sources. The matcher and notifier do work per tender per user: one new tender can match hundreds of profiles and become hundreds of alerts, so their load grows with the number of users. That is why there is a queue between the processor and the matcher, not only in front of the notifier. The processor finishes a tender, saves it and publishes tender.created in the same transaction, then moves on to the next tender. It never waits for matching. When the user base grows, matching and alerting can fall behind or be scaled up on their own (more workers, or a separate process) without slowing down collection and AI reading, and a slow matcher only makes the tender.created queue longer.

| Component | Responsibility | Main technology |
| :---- | :---- | :---- |
| [collector](modules/collector.md) | Fetch raw tenders from every configured source and publish tender.collected | TypeScript module, plugin per source type |
| Queue | Carry jobs between modules; keep them until processed; retry on failure | DbQueue on the queue_jobs table now; Redis Streams later |
| [processor](modules/processor.md) | Clean, de-duplicate, detect amendments, read documents with AI, create embeddings | TypeScript module, LLM API, embedding model |
| [matcher](modules/matcher.md) | Compare tenders with business profiles, rank them and learn from feedback | PostgreSQL + pgvector |
| [notifier](modules/notifier.md) | Deliver alerts on each user's chosen channels, with retries and a delivery log | TypeScript module, plugin per channel |
| [accounts](modules/accounts.md) | Login with email OTP, user profile and alert channels | TypeScript module |
| REST API | One Express server under /api/v1; each module adds its own routes | Express 5 |
| Web app | Onboarding, dashboard, recommended tenders, feedback, settings | Next.js (nivida-frontend repository) |
| Storage | Structured data, vectors and queue jobs; original tender documents | PostgreSQL + pgvector; S3-compatible object storage |

**Why this style:** one process is simple to build, test and deploy while the product is young, but the module boundaries are drawn as if each module were a service. Slow work never blocks the rest: if 500 tenders arrive at once they wait in the queue instead of overloading the processor, and the collector keeps running. New source types and channels are added as plugins. When real load shows that one module needs more capacity, that module moves to its own process and the queue moves to Redis, as described in Scaling.

## Domains (Domain Driven Design)

| Bounded context | Type | Aggregates / entities | Owned by |
| :---- | :---- | :---- | :---- |
| Tender Sourcing | Supporting | Source, Collector plugin, Collection run, Raw tender | collector |
| Tender Intelligence | Core | Tender (aggregate root) with Versions, Documents, AI summary, Vector | processor |
| Matching & Recommendation | Core | Business profile, Profile vector, Match, Feedback | matcher |
| Notification | Supporting | Notification, Channel plugin, Template | notifier |
| Identity & Accounts | Generic | User / Organisation, Alert channel preference | accounts |

```mermaid
flowchart LR
    subgraph S["Tender Sourcing (supporting) - collector"]
        S1["Source (config)"]
        S2["Collector plugin"]
        S3["Collection run"]
        S4["Raw tender"]
    end
    subgraph T["Tender Intelligence (core) - processor"]
        T1["Tender (aggregate root)"]
        T2["Tender version"]
        T3["Tender document"]
        T4["AI summary + fields"]
        T5["Tender vector"]
    end
    subgraph M["Matching & Recommendation (core) - matcher"]
        M1["Business profile"]
        M2["Profile vector"]
        M3["Match (score, reason)"]
        M4["Feedback"]
    end
    subgraph N["Notification (supporting) - notifier"]
        N1["Notification (status)"]
        N2["Channel plugin"]
    end
    subgraph I["Identity & Accounts (generic) - accounts"]
        I1["User"]
        I2["Alert channel preference"]
    end
    S -->|tender.collected| T
    T -->|"tender.created / tender.amended"| M
    M -->|match.found| N
    I --> M
    I --> N
```

*Bounded contexts and the events between them*

## Use Cases

```mermaid
flowchart LR
    BU(["Business user"])
    AD(["Admin"])
    SC(["Scheduler"])
    subgraph SYS["Nivida tender recommendation system"]
        U1["Sign up + describe business"]
        U2["Choose alert channels"]
        U3["View recommended tenders"]
        U4["Give feedback"]
        U5["Save / track tender"]
        U6["Receive alerts"]
        U7["Add / configure source"]
        U8["Monitor collectors + AI"]
        U9["Run collectors"]
        U10["Process tender with AI"]
        U11["Match + recommend"]
        U12["Detect amendment"]
        U13["Send notifications"]
    end
    BU --- U1 & U2 & U3 & U4 & U5 & U6
    AD --- U7 & U8
    SC --- U9 & U10 & U11 & U12 & U13
```

*Use case diagram*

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

## Tender Lifecycle

Every tender moves through a fixed set of states. Only the processor changes the state, through one function, and every change is logged. The full list of states and allowed transitions is in the [processor module](modules/processor.md#tender-state-machine).

```mermaid
stateDiagram-v2
    [*] --> received: tender.collected (new, not a duplicate)
    received --> open: pipeline finished
    received --> failed: 5th failure of a stage
    failed --> received: admin replays the job
    open --> amended: tracked field or document hash changed
    amended --> amended: another change while applying
    amended --> open: change applied, tender.amended published
    open --> closed: closing_at passed (hourly job)
    closed --> amended: corrigendum extends the date
    open --> cancelled: cancellation notice
    closed --> awarded: award notice
    cancelled --> [*]
    awarded --> [*]
```

*Tender states and the events that move a tender between them*

## Data Model

PostgreSQL holds all structured data, and the pgvector extension stores the tender and profile vectors in the same database. Original documents are kept in object storage; only their path, hash, protection status and extracted text are in the database. All times are stored in UTC (TIMESTAMPTZ) and shown in IST. Primary keys are BIGINT identities; event IDs are UUIDs.

```mermaid
erDiagram
    sources ||--o{ collection_runs : "has"
    sources ||--o{ source_row_hashes : "remembers"
    sources ||--o{ tenders : "first found"
    sources ||--o{ tender_sources : "lists"
    tenders ||--o{ tender_sources : "is on"
    tenders ||--|| tender_ai : "has"
    tenders ||--o{ tender_versions : "has"
    tender_versions ||--o{ tender_documents : "has"
    tenders ||--o{ tender_status_history : "has"
    users ||--|| business_profiles : "has"
    users ||--o{ alert_channels : "has"
    users ||--o{ matches : "gets"
    tenders ||--o{ matches : "in"
    users ||--o{ feedback : "gives"
    tenders ||--o{ feedback : "gets"
    users ||--o{ notifications : "receives"
    alert_channels ||--o{ notifications : "sent on"
    tenders ||--o{ notifications : "about"

    sources {
        bigint id PK
        varchar name
        source_type type
        varchar base_url
        jsonb config_json
        varchar schedule
        boolean active
        timestamptz next_run_at
        timestamptz running_since
        int consecutive_failures
        timestamptz breaker_retry_at
    }
    collection_runs {
        bigint id PK
        bigint source_id FK
        timestamptz started_at
        run_status status
        response_status detail
        int found_count
        text error
    }
    tenders {
        bigint id PK
        bigint source_id FK
        varchar external_id
        opportunity_type type
        char fingerprint
        text title
        varchar state
        numeric value_inr
        timestamptz closing_at
        tender_status status
        int current_version
    }
    tender_ai {
        bigint tender_id PK
        text summary
        jsonb fields_json
        int schema_version
        vector embedding
    }
    tender_sources {
        bigint source_id PK
        varchar external_id PK
        bigint tender_id FK
        text url
        timestamptz first_seen_at
        timestamptz last_seen_at
    }
    tender_versions {
        bigint id PK
        bigint tender_id FK
        int version_no
        jsonb changes_json
        text ai_change_note
    }
    tender_documents {
        bigint id PK
        bigint version_id FK
        text storage_path
        char sha256
        protection_status protection_status
        text extracted_text
    }
    tender_status_history {
        bigint id PK
        bigint tender_id FK
        tender_status from_status
        tender_status to_status
        timestamptz changed_at
    }
    users {
        bigint id PK
        varchar name
        citext email
        varchar phone
        varchar role
    }
    business_profiles {
        bigint id PK
        bigint user_id FK
        text description
        text[] states
        numeric min_value
        numeric max_value
        real match_threshold
        jsonb feedback_stats
    }
    alert_channels {
        bigint id PK
        bigint user_id FK
        channel_type type
        varchar address
        boolean verified
        boolean enabled
        alert_timing timing
        timestamptz unsubscribed_at
        unsubscribe_via unsubscribed_via
    }
    matches {
        bigint id PK
        bigint user_id FK
        bigint tender_id FK
        real score
        text[] reasons
    }
    feedback {
        bigint id PK
        bigint user_id FK
        bigint tender_id FK
        feedback_signal signal
        feedback_reason reason
    }
    notifications {
        bigint id PK
        bigint user_id FK
        bigint channel_id FK
        bigint tender_id FK
        notification_status status
        date digest_on
        int attempts
        char idempotency_key
    }
    queue_jobs {
        bigint id PK
        varchar topic
        jsonb payload
        varchar status
        int attempts
        timestamptz next_run_at
        text last_error
    }
```

*Entity relationship diagram*

### Main Tables

**sources** \- one row per configured source.

| Column | Type | Null | Key / rule | Meaning |
| :---- | :---- | :---- | :---- | :---- |
| id | BIGINT | No | PK | Source ID |
| name | VARCHAR(120) | No | Unique | For example "Uttarakhand eProcurement" |
| type | source\_type enum | No |  | website, api\_json, rss, browser |
| base\_url | VARCHAR(500) | No |  | Home page of the portal, for example https\://uktenders.gov.in |
| config\_json | JSONB | No | default {} | Page URLs, selectors or JSON paths, rate limit, browser profile, proxy pool, bypass settings |
| schedule | VARCHAR(50) | No |  | Cron expression, for example every 30 minutes |
| active | BOOLEAN | No | default true | Paused sources are skipped; circuit breaker sets false |
| next\_run\_at | TIMESTAMPTZ | Yes | Index | Next scheduled run; null while paused |
| running\_since | TIMESTAMPTZ | Yes |  | Set while a run is going (one run per source at a time) |
| consecutive\_failures | INT | No | default 0 | Failed runs in a row; 5 pause the source |
| breaker\_retry\_at | TIMESTAMPTZ | Yes |  | Next test run while the circuit breaker has paused the source; null otherwise, also when an admin paused it |
| created\_at, updated\_at | TIMESTAMPTZ | No |  | Audit times |

**tenders** \- one row per tender (or other opportunity, see Beyond Tenders), whatever the number of versions.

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
| status | tender\_status enum | No | Index | See Tender Lifecycle |
| current\_version | INT | No | default 1 | Latest version number |
| created\_at, updated\_at | TIMESTAMPTZ | No |  | Audit times |

| Table | Main columns (type) | Keys and indexes |
| :---- | :---- | :---- |
| collection\_runs | started\_at, finished\_at (TIMESTAMPTZ), status (run\_status: ok, failed, blocked, layout\_changed), detail (response\_status: the classifier result, nullable), retried (BOOLEAN), found\_count, new\_count (INT), http\_status (INT), error (TEXT) | PK id; FK source\_id; index (source\_id, started\_at) |
| source\_row\_hashes | external\_id (VARCHAR 120), row\_hash (CHAR 64, SHA-256 of the cleaned row), first\_seen\_at, last\_seen\_at (TIMESTAMPTZ) | PK (source\_id, external\_id); FK source\_id; index last\_seen\_at. Change detection, see [collector](modules/collector.md#change-detection) |
| tender\_sources | external\_id (VARCHAR 120), url (TEXT), first\_seen\_at, last\_seen\_at (TIMESTAMPTZ) | PK (source\_id, external\_id); FK source\_id, tender\_id. One row per portal a tender is on, see [duplicate detection](duplicate-detection.md) |
| tender\_versions | version\_no (INT), changes\_json (JSONB), ai\_change\_note (TEXT), created\_at | PK id; FK tender\_id; unique (tender\_id, version\_no) |
| tender\_documents | url (TEXT), storage\_path (TEXT), sha256 (CHAR 64), size\_bytes (BIGINT), protection\_status (enum, null until downloaded), extracted\_text (TEXT) | PK id; FK version\_id; unique (version\_id, url); index sha256 |
| tender\_ai | summary (TEXT), fields\_json (JSONB, schema in AI Extraction Model below), schema\_version (INT), model (VARCHAR), created\_at, embedding (VECTOR 1536\, added with the embedding stage) | PK \= FK tender\_id; HNSW index on embedding |
| ai\_answers | model (VARCHAR), answer (TEXT, JSON), created\_at (TIMESTAMPTZ) | PK request\_hash (CHAR 64) |
| users | name (VARCHAR), email (CITEXT), phone (VARCHAR 15), role (user / admin), created\_at | PK id; unique email; unique phone |
| otp\_codes | code\_hash (bcrypt), expires\_at, failed\_attempts (INT), locked\_until (TIMESTAMPTZ), created\_at | PK email (CITEXT); one row per email, deleted after a successful login |
| business\_profiles | description (TEXT), match\_threshold (REAL, default 0.45), feedback\_stats (JSONB: answers, liked and disliked work terms), states (TEXT\[\]), min\_value, max\_value (NUMERIC, null \= no limit), types (opportunity\_type\[\]), created\_at, updated\_at; base\_embedding and embedding (VECTOR 1536, original and feedback-adjusted) are added with the embedding stage | PK id; FK user\_id, unique; HNSW index on embedding |
| matches | score (REAL 0-1), reasons (TEXT\[\]), created\_at, updated\_at | PK id; FK user\_id, tender\_id; unique (user\_id, tender\_id); index (user\_id, score) |
| feedback | signal (relevant / not\_relevant / saved; opened and ignored are not built yet), reason (feedback\_reason, only with not\_relevant), channel (email / whatsapp / web), created\_at, updated\_at | PK id; FK user\_id, tender\_id; unique (user\_id, tender\_id, signal); at most one of relevant and not\_relevant per user and tender. Not linked to a match: matches are replaced when the profile changes, answers stay |
| alert\_channels | type (channel\_type), address (VARCHAR), verified, enabled (BOOLEAN), timing (instant / daily), unsubscribed\_at (TIMESTAMPTZ), unsubscribed\_via (link / list\_header / whatsapp\_stop / spam\_complaint / settings), code\_hash, code\_expires\_at, code\_failed\_attempts (until verified) | PK id; FK user\_id; unique (user\_id, type) |
| notifications | channel\_type, kind (new / amendment), status (notification\_status), reasons (TEXT\[\]), version\_no (INT), digest\_on (DATE), attempts (INT), last\_error (TEXT), idempotency\_key (CHAR 64\), sent\_at, created\_at, updated\_at (TIMESTAMPTZ) | PK id; FK user\_id, channel\_id (null once the channel is removed), tender\_id; unique idempotency\_key; index (updated\_at), (status, updated\_at), (channel\_id, digest\_on) |
| tender\_status\_history | from\_status, to\_status (tender\_status), event (VARCHAR), changed\_at | PK id; FK tender\_id |
| queue\_jobs | topic (VARCHAR), payload (JSONB), status (pending / running / done / dead), attempts (INT), next\_run\_at (TIMESTAMPTZ), last\_error (TEXT), correlation\_id, created\_at | PK id; index (status, next\_run\_at); dead rows are the dead letter queue |

### Enumerations

| Enum | Values |
| :---- | :---- |
| source\_type | website, api\_json, rss, browser |
| opportunity\_type | tender, grant, auction, rfp (more added by configuration) |
| tender\_status | received, open, amended, closed, cancelled, awarded, failed |
| run\_status | ok, rate\_limited, js\_required, blocked, captcha, layout\_changed, error |
| protection\_status | readable, protected, password\_supplied, login\_required, failed |
| channel\_type | email, whatsapp, sms, telegram |
| feedback\_reason | wrong\_area, wrong\_work, too\_big, too\_small, other |
| notification\_status | sending, sent, delivered, retrying, dead (the waiting job itself is in queue\_jobs) |

### AI Extraction Model

The LLM reads the important parts of the tender documents and must return one JSON object in the shape below. The processor validates it with a zod schema. A value the AI cannot find, or one that does not fit the schema, is stored as null; we never let it guess. Every field also gets a confidence value and the page it came from, so the web app can show low-confidence values with a warning and a user can check the source.

The AI itself returns a list with only the fields it found (field, value, confidence, page), because providers limit how many values of an answer schema may be null and do not accept free keys; the processor turns the list into the shape below. documents\_locked is set by the processor, not by the AI.

The fields are grouped by what a contractor looks at when deciding whether to bid. Most of them are optional, because many tenders (especially notice-only or locked ones) do not have them.

```
{
  "schema_version": 2,

  "identity": {
    "nit_number": "string | null",              // tender / NIT reference number as printed
    "department": "string | null",              // e.g. "PWD Uttarakhand"
    "division": "string | null",                // office that issued it, e.g. "Construction Division, Vikasnagar"
    "tender_type": "open | limited | single | global | null",
    "bid_system": "single_cover | two_cover | three_cover | null",
    "contract_type": "item_rate | percentage_rate | lump_sum | epc | rate_contract | null"
  },

  "work": {
    "work_description": "string",               // one sentence in simple English
    "work_type": "works | goods | services | consultancy",
    "category": "string | null",                // e.g. "road", "building", "water supply", "IT hardware"
    "keywords": ["string"],                     // 3-8 terms used for matching
    "scope_items": [ { "item": "string", "quantity": "string | null" } ],   // top items from the scope / BOQ
    "completion_period_days": "number | null",
    "locations": [ { "state": "string", "district": "string | null",
                     "block": "string | null", "village": "string | null",
                     "site_text": "string | null" } ]   // one entry per site; LGD codes are added later by the processor
  },

  "money": {
    "estimated_value_inr": "number | null",
    "emd_inr": "number | null",
    "emd_exemption": "string | null",           // e.g. "MSE and startups exempt"
    "tender_fee_inr": "number | null",
    "performance_security_percent": "number | null",
    "payment_terms": "string | null",
    "price_variation": "boolean | null",
    "mobilisation_advance_percent": "number | null"
  },

  "eligibility": {
    "registration_class": "string | null",      // e.g. "Class C or above, PWD Uttarakhand"
    "min_turnover_inr": "number | null",
    "turnover_years": "number | null",          // average over how many years
    "experience_years": "number | null",
    "similar_work": "string | null",            // e.g. "3 similar works of 40% value in last 5 years"
    "required_certificates": ["string"],        // GST, PAN, EPF, ISO 9001, electrical licence ...
    "jv_allowed": "boolean | null",
    "local_preference": "string | null",        // e.g. "only contractors registered in Uttarakhand"
    "mse_relaxation": "string | null"
  },

  "dates": {
    "published_at": "ISO date-time | null",
    "document_download_end": "ISO date-time | null",
    "pre_bid_meeting": "ISO date-time | null",
    "site_visit": "ISO date-time | null",
    "bid_submission_end": "ISO date-time",
    "bid_opening": "ISO date-time | null",
    "financial_bid_opening": "ISO date-time | null"
  },

  "submission": {
    "mode": "online | offline | both | null",
    "physical_documents_by": "ISO date-time | null",   // hard copies still needed after e-submission
    "documents_to_submit": ["string"]
  },

  "contact": {
    "officer": "string | null",                 // public tendering officer as printed in the notice
    "phone": "string | null",
    "email": "string | null",
    "address": "string | null"
  },

  "documents_locked": "boolean",
  "summary": "3-4 lines in simple English",

  "notable_points": [
    { "title": "string", "detail": "string", "source_quote": "string", "page": "number | null" }
  ],
  "other_facts": [
    { "label": "string", "value": "string", "page": "number | null" }
  ],

  "confidence": { "<field path>": "0.0 - 1.0" },
  "source_pages": { "<field path>": "number" }
}
```

| Group | Why we need it |
| :---- | :---- |
| identity | Shown on the tender page; nit\_number and division also help duplicate detection |
| work | Main input for matching: description, category, keywords and scope items go into the embedding; locations drive the state and district filters |
| money | Value and EMD filters; EMD exemption and payment terms matter a lot to small firms |
| eligibility | Lets us warn "you may not be eligible" before the user spends time on the documents |
| dates | Deadline alerts and the days-left badge; pre-bid and site visit dates are often missed |
| submission | Tells the user if hard copies are still needed, which is easy to miss |
| contact | Who to call for clarifications; only the public officer details printed in the notice |
| notable\_points, other\_facts | Things the fixed schema does not cover (below) |

#### Notable points: what the AI thinks is special about this tender

A fixed schema cannot cover everything. Tenders often have one or two conditions that decide whether a contractor bids, and they are different every time: work at high altitude that only runs from April to October, a mandatory site visit certificate, a reverse auction after the technical round, a heavy penalty for delay, a very short completion period, a material that must come from one approved plant. So the AI also fills notable\_points: up to 5 short points about what is unusual or important in this tender compared with a normal one of its type.

The AI decides what goes here, but the processor applies these rules:

* Each point must have a source\_quote copied from the document. The processor checks that the quote is really in the extracted text (spaces and case ignored). A point whose quote is not found is dropped, so the AI cannot make things up here.

* At most 5 points, each title under 60 characters and each detail under 200 characters. Points that only repeat a schema field (value, EMD, closing date) are dropped.

* Notable points are shown on the tender page as "Worth knowing" with the page number, and the first one can be used in the alert message.

* Their text is added to the embedding input, so a profile that says "we do work in hill areas" can match a tender whose only hint of that is a notable point.

* They are never used as hard filters, because they are free text.

#### Other facts: structured data outside the schema

other\_facts holds clear label and value pairs that the AI found but that have no field yet, for example "Defect liability period: 3 years" or "Number of lots: 4". They are stored and shown under "More details" on the tender page.

They also tell us how the schema should grow. Every week a query counts the labels in other\_facts. A label that appears in many tenders (for example more than 20 percent of one portal's tenders) is added as a real field in the next schema\_version, with its prompt and validation. Old rows keep their schema\_version, so the code reads each row with the matching schema.

### Indexes and Retention

* B-tree indexes on tenders (status, closing\_at), (state), fingerprint; notifications (status, next\_retry\_at).

* HNSW indexes on tender\_ai.embedding and business\_profiles.embedding for fast nearest-neighbour search.

* Closed tenders older than 2 years move to an archive table; document files are deleted 90 days after closing while extracted text is kept; done queue\_jobs rows older than 30 days are purged. collection\_runs and source\_row\_hashes are purged after 30 days as described in the [collector](modules/collector.md#purging-old-rows).

## Events Between Modules

### Event Model

Every event uses the same envelope, so any consumer can check, de-duplicate and trace it. The payload is versioned: a new optional field keeps the version; a breaking change creates a new version and consumers support both during the change-over.

```
{
  "event_id": "7f3c1a2e-...-uuid",       // unique; used for idempotency
  "event_type": "tender.created",
  "version": 1,                            // payload schema version
  "occurred_at": "2026-12-15T10:30:00Z",
  "producer": "processor",
  "correlation_id": "run-2026-12-15-0042", // follows one tender through all modules
  "payload": { "tender_id": 9812, "version_no": 1 }
}
```

| Event | Producer | Consumer | Payload |
| :---- | :---- | :---- | :---- |
| tender.collected | collector | processor | source\_id, external\_id, raw fields, document URLs |
| tender.created | processor | matcher | tender\_id, version\_no |
| tender.amended | processor | matcher | tender\_id, version\_no |
| profile.saved | matcher (REST API) | matcher (job) | user\_id; also sent when the user resets the learned preferences |
| match.found | matcher | notifier | user\_id, tender\_id, reasons, kind (new / amendment); score for new; version\_no for amendment |
| digest.scheduled | notifier | notifier | channel\_id, day (YYYY-MM-DD) |
| feedback.received | matcher (REST API) | matcher (job) | user\_id, tender\_id, signal, reason |
| notification.failed | notifier | admin monitoring | notification\_id, channel, error |

### Job Retry Handling

Alerts have their own retry rules (see the [notifier](modules/notifier.md)), but the jobs between modules can fail too: the process can crash while reading a PDF, the AI API can be down, or the database can be briefly unavailable. The queue gives at-least-once delivery: no job is lost, a job may run more than once, and handlers are written so that a repeat has no effect.

**1. Publish safely.** A module never writes to its tables and to the queue as two separate steps. The data change and the queue_jobs row are written in one database transaction, so a crash can never save a tender without telling the next module. The queue_jobs table is our outbox.

**2. Mark done only after success.** The dispatcher hands a due job to its subscriber. The job is marked done only after the handler's work is committed. If the process crashes, the job is still pending in the table and is picked up again on restart.

**Collection is different.** Collection runs do not use the queue. Each source has at most one run at a time and one retry, and a failure is only a row in collection\_runs (see [Collection Runs and Retries](modules/collector.md#collection-runs-and-retries)).

**3. Retry with back-off.** A failed job gets next_run_at in 30 seconds, then 2 minutes, 10 minutes and 1 hour.

**4. Temporary and permanent errors.** Timeouts, AI rate limits and database errors are temporary and retried. A job that fails validation or points to data that does not exist is a poison job: retrying cannot fix it, so it goes straight to the dead letter queue and never blocks other jobs.

**5. Dead letter queue.** After 5 attempts the job's status becomes dead, with the last error. The admin page lists dead jobs; after fixing the cause the admin can replay one or all.

**6. Idempotent handlers.** Every handler is safe to run twice. Database rules guard it: unique (source\_id, external\_id) for tenders, unique (user\_id, tender\_id) for matches, and the notification idempotency key.

**7. Ordering.** Jobs for one tender carry its version number; a handler ignores an amendment older than the version it already has, so a late retry cannot overwrite newer data.

**8. Monitoring.** Per topic: pending jobs, age of the oldest pending job and dead jobs. An alert is raised when the oldest pending job is older than 15 minutes or dead jobs grow (see [metrics and alerts](metrics-and-alerts.md)).

```mermaid
flowchart TD
    A["Producer module<br/>DB change + queue_jobs row<br/>in one transaction"] --> B["Dispatcher<br/>hands due jobs to the subscriber"]
    B --> C{"Already done?<br/>idempotency key / unique rule"}
    C -->|"yes: mark done, skip"| Z["done"]
    C -->|no| D["Do the work<br/>parse, AI, save ..."]
    D -->|success| E["Commit, job status done"]
    D -->|"temporary error or crash"| F["Job stays pending<br/>next_run_at with back-off<br/>30 s, 2 min, 10 min, 1 h"]
    F -->|"attempts left"| B
    F -->|"5th failure or poison<br/>(invalid payload, missing data)"| G["status = dead (DLQ)<br/>admin inspects, fixes, replays"]
```

*Job retry handling with back-off and a dead letter queue*

When a module moves to its own service, the same rules map onto Redis Streams: queue_jobs stays as the outbox, consumer groups replace the dispatcher and a dead letter stream replaces the dead status.

## Beyond Tenders: Opportunity Types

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

## Technology Choices

| Area | Choice | Reason |
| :---- | :---- | :---- |
| Backend | TypeScript (strict) on Node.js 22, Express 5, zod | One language for backend and frontend; strong typing; mature libraries |
| Queue | DbQueue on PostgreSQL (queue_jobs) behind a Queue interface; Redis Streams later | No extra infrastructure at the start; same interface when we need more scale |
| Database | PostgreSQL 16 + pgvector | Relational data and vector search in one database |
| Document storage | S3-compatible object storage (SeaweedFS in development) | Cheap storage for large PDFs and ZIPs |
| Collection | cheerio for HTML, Playwright for JavaScript-only portals, proxy pool and CAPTCHA solving where portals block us | Works on plain and protected portals |
| Text extraction | pdfjs-dist; PaddleOCR (Baidu, open source) for scanned pages and CAPTCHA images | Text PDFs and scanned PDFs. PaddleOCR runs as a small Python service (ocr-service/) next to the app, with the ONNX models inside its image |
| AI | Claude API (claude-haiku-5-5 by default, behind the LlmClient interface) + embedding model (not chosen yet) | Field extraction, summaries, change notes, embeddings |
| Alerts | nodemailer (SMTP or Amazon SES), WhatsApp Business API | Reliable email; WhatsApp needs approved templates |
| Web | Next.js (nivida-frontend) + REST API | Onboarding, dashboard, feedback |
| Monitoring | prom-client, Prometheus, Grafana, Alertmanager | Metrics and alerts per module |
| Deployment | Docker Compose on one VPS at start; containers per module later if needed | Simple to run now, room to grow |

## Data Volume and Resources

Estimates assume all sources are working and about 1,000 new tenders a day; they should be checked against real logs.

| Item | Per day | Per year | Note |
| :---- | :---- | :---- | :---- |
| Portal pages fetched | about 3,500 requests, 310 MB | about 110 GB transfer | From the current collector design |
| New tenders | about 1,000 | about 365,000 | Estimated |
| Tender documents | about 3 GB (3 MB per tender) | about 1 TB if all kept | Keep files 90 days after closing; keep extracted text |
| LLM input | about 15 million tokens | about 5.5 billion tokens | About 15,000 tokens per tender; send key sections only |
| Vectors | about 6 MB | about 2.2 GB | 1,536 dimensions x 4 bytes per tender |
| Database rows (excl. vectors) | about 1-2 MB | about 0.5 GB | Tenders, versions, matches, notifications |

A single tender takes about 10-30 seconds of AI time, so about 1,000 tenders a day fit easily in one process with a few AI calls running in parallel. Starting resources: 2 vCPU and 4 GB RAM for the services and PostgreSQL, 50 GB SSD, and object storage for documents. The LLM API is the main running cost; it is controlled by sending only key sections and caching by document hash.

## Scaling

The first release runs as one process, and that is enough for the expected volume (about 1,000 tenders a day). We still watch every module on its own load signal, so we know early which part needs more capacity. All state is in PostgreSQL and object storage, so the process itself can be restarted or replaced at any time.

| Module | Load signal | What we do when it grows | Limits and notes |
| :---- | :---- | :---- | :---- |
| collector | Due sources waiting; run time | Spread schedules; then run the collector in its own process | Per-site rate limit still applies, so more capacity never means more requests to one portal |
| collector (browser) | JavaScript-only sources due | Run headless browsers in their own container, scaled to zero when idle | About 1 GB RAM per browser |
| processor | Pending tender.collected jobs | Raise parallel jobs; then move the processor to its own process with Redis | Light CPU work apart from OCR |
| AI calls | AI tokens per minute; pending AI work | Shared token bucket keeps calls under the provider limit; extra work waits in the queue | Cache of answers (ai\_answers) |
| matcher | Pending tender.created / tender.amended jobs; number of users | Raise parallel matcher jobs; split the matching of one tender into batches of users; read replica when search grows; then its own process | Grows with users, not tenders. The queue in front of it keeps the processor running at its own pace |
| notifier | Pending match.found jobs; retry queue | Per-channel limits; move bulk email to Amazon SES; scaled together with the matcher | Grows with users; bounded by provider limits |
| REST API | CPU above 60 percent; request rate | Run 2 or more copies behind a load balancer | Stateless; sessions in cookies |
| PostgreSQL | Connections, CPU, query time | Vertical first; then a read replica | PgBouncer when there are several processes |

**Scale planes.** Two groups of modules grow for different reasons. Collector and processor follow the number of tenders and portals. Matcher and notifier follow the number of users, because each tender fans out to every matching profile. The tender.created and tender.amended queue sits between the two groups, so each group is scaled on its own signal and one group never slows the other.

**When to split a module out.** If a module's queue lag or CPU stays high for days, it moves to its own process: the queue switches from DbQueue to Redis Streams (same interface), and the module's code does not change. Phase 6 of the [backend plan](backend-lld.md#phase-wise-development-plan) makes this decision from real load.

**Traffic patterns.** Load is not even: portals publish most tenders on working days between 10 am and 6 pm, and the end of the financial year (January to March) is busier. The queue absorbs peaks; autoscaling clears the backlog within the 30-minute alert target (NFR-4). At night the collectors and AI workers scale down to their minimum.

**Back-pressure.** If the AI provider is slow or down, jobs wait in the queue instead of failing, and the collector keeps working. If more than 2,000 jobs are pending, the admin is alerted and low-priority work (re-embedding old tenders) is paused.

## Security and Privacy

* Login with email code or Google; sessions in HttpOnly cookies; admin pages need an admin role.

* API keys (LLM, WhatsApp, email) kept in a secrets store or environment variables, never in code.

* Only business description, contact details and preferences are stored; users can delete their account and data.

* Collectors keep to each portal's rate limits. They work around bot protection (JavaScript checks, CAPTCHAs, IP blocks) as described in the [collector](modules/collector.md#handling-bot-detection), but never guess document passwords or log in with someone else's account. Proxy and CAPTCHA-solver keys are secrets like any other.

* Documents in object storage are encrypted at rest; passwords published in tender notices are stored encrypted and never logged.

* Every module logs errors centrally; queue length and failure rates are monitored.

## Proof of Concept Plan

**Status:** the existing demo proves only collection from portals and email alerts. The new parts of this design have not yet been tested. Before full development, a proof of concept (POC) will test the riskiest assumptions on real data. Results will be added to this section when the POC is done.

| \# | What is tested | How | Success criteria |
| :---- | :---- | :---- | :---- |
| 1 | AI extraction accuracy | 30 real tender PDFs from 5 portals; compare AI fields with fields checked by hand | At least 90 percent of key fields (value, EMD, dates, location) correct |
| 2 | Embedding recommendations | 10 business paragraphs and 200 tenders; a person marks which tenders fit | At least 7 of the top 10 recommendations relevant |
| 3 | Portal access survey | Run the classifier and the bypass methods on every planned portal for one week | Known status (ok, rate limited, JavaScript, CAPTCHA, blocked) for every portal, and which bypass works |
| 4 | Protected documents | Inspect documents of 500 tenders | Measured share of protected and login-only documents per portal |
| 5 | Event reliability | Kill the process during processing; replay duplicate jobs | No lost jobs, no duplicate tenders or alerts |
| 6 | Cost and speed | Measure AI tokens and time per tender | Cost per tender and per month within budget; under 30 seconds per tender |

| Result | Value |
| :---- | :---- |
| AI extraction accuracy | To be measured |
| Top-10 relevance | To be measured |
| Portals with bot protection | To be measured |
| Protected documents | To be measured |
| AI cost per tender | To be measured |

## Implementation Phases

Development follows the phases in [backend-lld.md](backend-lld.md#phase-wise-development-plan), with the frontend in step. Phase 0 is the proof of concept above; its results are written back into this document before Phase 2 starts.

## Document map

| Document | What it covers |
| :---- | :---- |
| [architecture.md](architecture.md) | Root document: the whole system at a high level |
| [backend-lld.md](backend-lld.md) | How the backend is built: folders, layers, queue, REST API summary, testing, phases |
| [modules/collector.md](modules/collector.md) | Collector module: sources, plugins, bot detection |
| [modules/processor.md](modules/processor.md) | Processor module: pipeline, AI reading, documents, amendments, tender states |
| [modules/matcher.md](modules/matcher.md) | Matcher module: onboarding, embedding matching, scoring, feedback loop |
| [modules/notifier.md](modules/notifier.md) | Notifier module: channels, alert retries, dead letters |
| [modules/accounts.md](modules/accounts.md) | Accounts module: login, profile, alert channels |
| [api-contracts.md](api-contracts.md) | Every endpoint: request, response, status codes, error messages |
| [metrics-and-alerts.md](metrics-and-alerts.md) | Every Prometheus metric and alert rule |
| [duplicate-detection.md](duplicate-detection.md) | Duplicate detection discovery |
