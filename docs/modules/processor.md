# Processor Module

Part of the [High Level Design](../architecture.md). Code: `src/modules/processor/`. The processor consumes tender.collected and publishes tender.created and tender.amended for the [matcher](matcher.md) and [notifier](notifier.md).

## Overview

The processor turns raw tenders into clean, understood and searchable tenders. It consumes tender.collected events and runs each tender through a pipeline.

```mermaid
flowchart TD
    S((start)) --> A["Take job from queue"] --> B["Normalize fields"] --> C["Find by source + tender ID,<br/>then duplicate check"]
    C --> D{"Already exists?"}
    D -->|"no (new tender)"| E["Download documents"]
    D -->|yes| G{"Anything changed?"}
    G -->|no| H["Update last seen; stop"]
    G -->|yes| I["Amendment flow"]
    E --> J["Extract text (PDF / OCR)"] --> K["AI: extract fields + summary"] --> L["Create embedding (vector)"] --> M["Save tender v1 + vector"] --> N["Publish tender.created"] --> X((end))
```

*Processor pipeline*

| Stage | What it does | Output |
| :---- | :---- | :---- |
| 1\. Normalize | Clean text, convert dates and amounts to one format, map the organisation to a state | Normalized tender |
| 2\. Identify | Look up the tender by source \+ external ID, and by fingerprint across sources | New / existing |
| 3\. Amendment check | If it exists, compare tracked fields and document hashes; changes go to the amendment flow (below) | Change list or nothing |
| 4\. Download documents | Fetch PDFs / ZIPs, store them in object storage, record SHA-256 hash | Stored files |
| 5\. Extract text | Read text from PDFs; run OCR on scanned pages | Plain text |
| 6\. AI extraction | LLM reads the text and returns the extraction schema (fields, summary, notable points, other facts); quotes of notable points are checked against the text | Fields \+ summary \+ notable points |
| 7\. Embedding | Turn title \+ summary \+ key fields into a vector | Tender vector |
| 8\. Save and publish | Save tender version 1, AI result and vector; publish tender.created | Event for matching |

## AI Reading of Tender Documents

The LLM receives the important parts of the document (notice inviting tender, scope of work, eligibility, schedule, special conditions) and must answer in the fixed JSON schema described in [AI Extraction Model](../architecture.md#ai-extraction-model): identity, work and locations, money, eligibility, dates, submission, contact, a summary in simple English, and two open parts, notable\_points and other\_facts.

The answer is validated against the schema; missing or invalid fields are left empty instead of guessed. Answers are cached, so the same question is never paid for twice (see How the AI is used).

After validation the processor does three more checks:

* **Notable points are verified.** Each point's source\_quote must be found in the extracted text (spaces and case ignored), otherwise the point is dropped. At most 5 points are kept, and points that only repeat a schema field are removed.
* **Locations are resolved.** Each district, block and village name is matched to its LGD code, which is used by the matcher and by duplicate detection.
* **Embedding input is built.** Title, summary, category, keywords, scope items, locations and the notable points are joined into one text and sent to the embedding model.

## Password-Protected and Login-Only Documents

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

```mermaid
flowchart TD
    A["Download document"] --> B{"Inspect file<br/>PDF encrypted flag, ZIP flags,<br/>login page returned?"}
    B -->|readable| R["Extract text, AI reading"]
    B -->|password protected| P{"Password published<br/>in the notice?"}
    P -->|yes| PO["Open with it"] --> R
    P -->|no| PN["Mark protected,<br/>no cracking"]
    B -->|login required| LR["Mark login_required,<br/>admin is told; official API or feed if any"]
    PN --> T["Tender still saved from listing data;<br/>AI summary says documents are locked;<br/>user gets the portal link"]
    LR --> T
```

*Password-protected and login-only document handling*

## Amendment Flow

An amendment (corrigendum) is a change to a tender after it is published: a new closing date, changed value or EMD, a new or replaced document, or a cancellation. It is handled by its own flow so that it is never treated as a new tender (which would send duplicate alerts) and never missed (which would leave users with wrong dates).

1. Detect: the collector brings a tender whose source and external ID already exist, or a corrigendum link appears on the tender page.

2. Compare: the processor compares tracked fields (closing date, opening date, value, EMD, status) and the SHA-256 hash of every document with the latest version.

3. Explain: if anything changed, the LLM reads the old and new values or the corrigendum PDF and writes a short note, for example "Last date extended from 10 Jan to 20 Jan; EMD reduced to 1.5 lakh".

4. Version: a new row in tender\_versions stores the version number, the change list and the AI note; the tender points to its latest version. History is never overwritten.

5. Re-match: if the scope or value changed, the tender is embedded and matched again.

6. Notify: only users who saved or matched this tender are told, not everyone (see [matcher](matcher.md#what-is-built-now)).

7. Cancel: a cancellation notice moves the tender to Cancelled and interested users are told.


## Amendment Between Modules (sequence)

```mermaid
sequenceDiagram
    participant C as collector
    participant Q as Queue
    participant P as processor
    participant AI as AI clients
    participant M as matcher
    participant N as notifier
    C->>Q: tender.collected (same source + external_id)
    Q->>P: deliver job
    P->>P: compare tracked fields + document hashes
    P->>AI: old vs new values, change note
    AI-->>P: "Last date 10 Jan -> 20 Jan"
    P->>P: insert tender_versions v2, status amended
    P->>Q: publish tender.amended
    Q->>M: deliver job
    M->>M: find users to tell
    M->>Q: publish match.found (kind = amendment)
    Q->>N: deliver job, amendment alert
```

*A corrigendum for a tender we already have*

The amendment alert only goes to users who saved the tender or matched it, and did not mark it not relevant. Others never saw the tender, so a change note would not mean anything to them.

## Tender State Machine

Every tender has a status column. Only processor.service is allowed to change it, and it does that through one function, changeStatus(tender, event). The allowed moves are kept in a single map in processor/tender-status.ts. If a move is not in the map, the function returns an InvalidTransition error and nothing is saved. Every change is also written to tender\_status\_history (tender\_id, from\_status, to\_status, event, at), so when someone asks why a tender went missing from the dashboard we can look it up instead of guessing.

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

### States

| State | Meaning | Shown to users |
| :---- | :---- | :---- |
| received | Raw tender saved from tender.collected; the pipeline is still running on it | No |
| open | Processed and matched; bids are still being accepted | Yes |
| amended | A corrigendum was found and is being applied (new version, change note, alerts). Goes back to open once done | Yes, with the Amended badge |
| closed | Closing date has passed | Only in Saved and in search |
| cancelled | The department cancelled the tender (final) | Yes, with the Cancelled badge |
| awarded | Award of contract published (final) | Only in Saved and in search |
| failed | The pipeline failed 5 times on this tender | No, admin only |

### Transitions

| From | Event | Condition | To | What happens |
| :---- | :---- | :---- | :---- | :---- |
| (none) | tender.collected job | Not seen before and not a duplicate ([duplicate detection](../duplicate-detection.md)) | received | Raw row saved, pipeline starts |
| received | Pipeline finished | AI fields valid, or notice-only data for locked documents | open | tender.created published for matching |
| received | 5th failure of a stage |  | failed | Job marked dead, admin alerted |
| failed | Admin replays the job |  | received | Pipeline runs again from the start |
| open | Same tender collected again | A tracked field or a document hash changed | amended | New row in tender\_versions |
| amended | Another change arrives | Earlier change still being applied | amended | Both changes go into the same version |
| amended | Change applied | Change note saved, tender.amended published | open | current\_version \+ 1 |
| open | Hourly closing job | closing\_at is in the past | closed | No more matching or alerts |
| closed | Corrigendum extends the date | New closing\_at is in the future | amended | Users who saved it are told the date moved |
| open | Cancellation notice found |  | cancelled | Users who were alerted or saved it are told |
| closed | Award notice found |  | awarded | Winner and contract value stored |

Anything not in this table is rejected, for example awarded to open or cancelled to amended. A cancel notice for a tender that is already closed is saved as a version, but the status stays closed. The unit tests go through every row of the table plus a few moves that must fail.

## Pipeline Stage Interface (code)

```ts
interface Stage {
  name: string;
  run(ctx: TenderContext): Promise<Result<TenderContext | "stop", StageError>>;
}

const pipeline: Stage[] = [normalize, identify, amendmentCheck, downloadDocuments,
                           extractText, aiExtract, embed, saveAndPublish];
```

TenderContext carries the raw tender, the existing tender (if any), documents, extracted text, AI fields and vector. A stage returns "stop" when the tender needs no more work (for example, an unchanged tender already seen). Each stage is unit tested alone. PDF text is read with pdfjs-dist and scanned pages with PaddleOCR (see Technology Choices in the [High Level Design](../architecture.md) for how it runs).

## Tables and Build Status

tenders, tender\_sources, tender\_versions, tender\_documents and tender\_status\_history (migration 008-processor-tenders.sql) belong to this module; see the data model in [architecture.md](../architecture.md). tender\_ai (migration 009-processor-tender-ai.sql) holds the AI result; its embedding column comes with the embedding stage, because its size depends on the model.

Built so far:

* **Intake** (`processor.service.ts`): the module subscribes to tender.collected. A new tender is saved as received, with version 1, its document URLs, its source and the first history row, in one transaction. nivida\_processor\_tenders\_total counts new and rejected.
* **Normalize** (`stages/normalize.ts`): spaces cleaned; the closing date read; the state found; the fingerprint computed.
* **Download documents** (`stages/download-documents.ts`, `stages/inspect-file.ts`, `stages/pdf.ts`): every document is downloaded, inspected and stored in object storage; tender\_documents gets the protection status, path, SHA-256 and size. nivida\_processor\_stage\_duration\_seconds records the stage download.
* **Extract text** (`stages/extract-text.ts`, `stages/pdf.ts`): the text of every readable PDF, and of the PDFs inside a ZIP, is saved in tender\_documents.extracted\_text (stage extract).
* **AI extraction** (`stages/ai-prompt.ts`, `ai-schema.ts`, `ai-extract.ts`) works with any LlmClient (`src/shared/ai/llm.client.ts`). The provider is Claude (`claude.client.ts`):
  * **On or off:** the stage runs only when `ANTHROPIC_API_KEY` is set. Switch on OCR first and check it on real tenders: a tender is sent to the AI once, and its answer is kept.
  * **Model:** `AI_MODEL`, by default claude-haiku-5-5 with medium effort. The quality is not measured on real tenders yet.
  * **Answer:** structured outputs make the answer follow the JSON Schema. The AI returns a list with only the fields it found, because Claude Haiku 5.5 allows 16 nullable values in a schema and the model has 39 single fields.
  * **Limits:** one call takes 2 minutes at most, with the SDK's 2 retries. A refusal is a permanent failure; a timeout, a bad answer or an API error is tried again by the queue.
  * **Cost:** `nivida_ai_cost_rupees_total` is an estimate: tokens used, the prices in `claude.client.ts` and `AI_USD_TO_INR`. It includes answers that failed. Set a spend limit in the Claude Console too; nothing in the app stops at the daily budget.
* **Tender states** (`tender-status.ts`, changeStatus in the service): every move of the Transitions table.

Rules the code adds to the design:

* **Dates.** Portals write the day first (30-Dec-2026 03:00 PM, 06/01/2027 11:00) or ISO. Without a time zone a date is IST. Without a time it is the end of that day in India, so a tender is never closed too early. A date that cannot be read is stored as null and logged, never guessed.
* **State.** The state code (UK, UP, as in the API) of the one state the organisation's name contains. Central bodies and names with two states get null until the AI stage reads the location.
* **Fingerprint.** SHA-256 of title, organisation and value without case, spaces and punctuation; the value is empty until it is known. It is only stored. Tenders of two sources are **not** merged on it: many different tenders share a short title and a department, and [duplicate detection](../duplicate-detection.md) puts keeping tenders apart first.
* **Seen again.** An unchanged tender only moves tender\_sources.last\_seen\_at. A tender that changed while it is still received is updated in place, because no user has seen it. A job older than last\_seen\_at is ignored, so a late retry cannot bring old data back.
* **Changed after received.** A new title, department, closing date or document list of a tender users can see is an amendment:
  * A new row in tender\_versions keeps the change list (changes\_json), written with fixed rules, for example "closing date moved to 6 Jan 2027". The tender page shows it. Documents that stay are copied to the new version and not downloaded again.
  * The tender is amended while the pipeline runs, and then open again; tender.amended is published in the same transaction. A second change before that goes into the same version.
  * The AI reads the tender again only when the title, department or documents changed. When it still fails in the last attempt, or refuses, the change is applied without it: value, EMD and summary are then empty.
  * A closed tender opens again only when its new closing date is in the future. Otherwise it, like a cancelled or awarded one, keeps its status and only gets the version.
* A payload that is not valid, or an unknown source, is a permanent error.

How documents are downloaded:

* **One request rate per portal.** Downloads go through the same SiteLimiter as the collector ([collector](collector.md)), one file after the other. A file waits at most 1 minute for its turn, and a job starts no new download or text extraction after 4 minutes and goes on in its next attempt, so it ends well before the queue's 10-minute lease.
* **Links are not trusted.** Only http and https to public IP addresses are allowed. The address is checked when the connection is made, on every redirect, so a link on a portal cannot reach our own network. Limits: 50 MB a file, 2 minutes a download, 5 redirects.
* **The bytes decide the type**, not the content type the portal sends: PDF, ZIP, or a web page. A web page with a password field, and HTTP 401 or 403, is login\_required. Any other web page or unknown format (also Word and Excel for now) is failed.
* **PDFs are opened in a worker thread** with a limit of 60 seconds and 512 MB, because a broken or hostile file must not stop the server. Loading pdf.js takes about a second, so up to 2 idle workers are kept for the next file; a worker whose file failed is ended. A PDF encrypted with an empty password opens for everyone and is readable. A ZIP is protected when any entry is encrypted.
* **Storage.** The original file is kept as documents/\<sha256\>, so the same file is stored once. Protected and unreadable files are kept too; web pages are not. Files are encrypted at rest by the storage (S3\_ENCRYPTION=AES256, the default).
* **Retries.** Each result is saved at once, so a retry downloads only what is missing. Timeouts, HTTP 408, 429 and 5xx are retried; after the 5th attempt the document is failed. A file the portal was never asked for (site on hold, server stopping) is not marked failed; that job goes to the dead letter queue.
* A tender with documents saved before this stage existed gets them when its job is replayed or its row on the portal changes.

Passwords published in a notice are not used yet: such a file is protected.

How text is read:

* **Pages stay apart.** Pages are separated by a form feed. A page without text is an empty page. The log line "tender document text read" has the number of such pages and of the pages read with OCR.
* extracted\_text is null until the document was read, and empty when it gave nothing, so it is not read twice.
* **Limits:** 2 minutes and 5 million characters a document; in a ZIP 50 PDFs of up to 50 MB each, unpacked in memory. What was read before a limit is kept, and the log says what was left out. Other files in a ZIP, ZIPs inside a ZIP and PDFs with a password inside a ZIP are left out.
* **OCR** (`ocr-service/`, `src/shared/ai/ocr.client.ts`) reads a page when its text layer has fewer than 100 characters, is typed in an old Hindi font, or has 2% or more characters without a letter in the PDF (many Hindi PDFs lose their vowel signs this way). It runs only when `OCR_URL` is set. One model reads Hindi and English; Hindi digits become 0-9.
  * **Old Hindi fonts.** PDFs typed in Kruti Dev or DevLys show Hindi but hold Latin letters. Such a page is recognised by common words (ds is के, esa is में). Other old fonts, such as Chanakya, are not recognised yet.
  * **Limits:** 20 pages and 2.5 minutes a document. The pages read before a limit are kept, and the log says how many were not read. When the service gives no answer the job is tried again.
  * **The service** has no authentication, so it must stay on the internal network. It has no write access and 2 GB of memory, and reads one page at a time. A page that takes more than a minute ends the process; Docker starts it again.
  * **Measured** on two made-up notices, blurred like a bad scan, with 2 CPU cores: about 4 seconds a page, 2 to 3% wrong characters in Hindi and under 1% in English. Not measured on real tenders yet.

To see what is read from real files, without a database: `npm run check:documents -- <file or folder> [--ocr]`. A Hindi PDF with 0 Hindi letters uses an old font.

How the AI is used:

* **What is sent.** Title, organisation, closing date and the document text with page numbers, at most 60,000 characters. When there is more, the first 4 pages of each document and the pages with key words (EMD, eligibility, scope, dates, in English and Hindi) go first; the log says how many pages were left out. Without any text the AI works from the listing only.
* **What is kept.** A value that does not fit the schema becomes null, and dates are stored in UTC. A notable point is dropped when its quote is shorter than 12 characters or not in a document, or when it repeats the value, EMD or closing date. Its page is the page the quote was found on.
* **tenders columns.** Value, EMD, district, state, published and closing date are filled only when the portal's list left them empty; district and state only when all sites agree.
* **Once per tender.** A tender with a tender\_ai row is not sent again. When its listing or documents change while it is received, the row is deleted and the AI reads it again.
* **Cache.** Every answer is kept in ai\_answers under the SHA-256 of the model, instructions, prompt and answer schema. The same question again, for example when a portal lists a tender under a new number or gives its documents new links, is answered from there at no cost. The key is the whole question and not only the document, because one notice can hold several tenders. A new model or new instructions ask again. Failures are not kept, and a cache that does not work only means that the AI is asked.
* **Failures.** A refusal is permanent; bad JSON, a timeout and an unavailable provider are retried.
* Text inside documents is not trusted: the prompt marks it as data, and the checks above apply to every answer.

Not built yet in this stage: LGD codes for locations.

After the AI stage the tender is opened (pipeline\_finished) and tender.created is published in the same transaction. A tender the AI has not read stays received and nobody sees it. At start-up, tenders that were read earlier but are still received are opened too.

**Housekeeping** (`housekeeping.ts`) runs at start-up and every hour. It closes open tenders whose closing date has passed (closing\_passed), and opens tenders that have been amended for more than 6 hours because their job was lost.

Not built yet: stage 7 (embedding), change notes written by the AI, a new file under an unchanged URL, cancellation and award notices, and duplicate detection across sources. Tenders saved as received before the AI stage was switched on are not read by themselves: their tender.collected jobs are done.

## Related

* Duplicate detection (identify stage): [duplicate detection](../duplicate-detection.md)
* Tender endpoints: [API contracts](../api-contracts.md)
* Processor metrics (stage time, AI tokens and cost, duplicates): [metrics and alerts](../metrics-and-alerts.md)
