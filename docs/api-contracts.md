# Nivida - API Contracts

This document lists every endpoint with its request, response, status codes and error messages, in the same order as the REST API section of [backend-lld.md](backend-lld.md#rest-api). The same contract is generated as an OpenAPI 3.1 document from the zod schemas and served at GET /api/v1/docs/openapi.json (public). The frontend generates its TypeScript types from it. It leaves out /health and the webhooks. There is no Swagger UI; any OpenAPI viewer can open the document.

## Common rules

```
* **Base path:** /api/v1. Locally the API runs on http\://localhost:4000/api/v1.
* **Auth:** a JWT in the nv_session cookie (HttpOnly, Secure, SameSite=Lax, 7 days), set by POST /auth/otp/verify. Admin routes also need role = admin.
* **Format:** JSON in UTF-8. Dates are ISO 8601 in UTC, for example 2026-12-20T09:30:00Z. Money is in rupees as a number, for example 2400000.
* **Request ID:** every response has an X-Request-Id header. The same ID is in the logs and in error bodies.
* **Lists:** ?limit=20\&cursor=<next_cursor>. The response is { "items": [...], "next_cursor": "..." }, and next_cursor is null on the last page. limit is 1 to 50.
* **Errors:** always the same body, shown below. message is safe to show to the user as it is; details is only filled for validation errors.

{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Some fields are not valid.",
    "details": [ { "field": "email", "message": "Enter a valid email address." } ],
    "request_id": "req_8f2c1a7d"
  }
}
```

## Error codes

| Code | HTTP | Message shown to the user | When |
| :---- | :---- | :---- | :---- |
| VALIDATION\_ERROR | 422 | Some fields are not valid. (plus one message per field) | Body, query or path fails the zod schema |
| UNAUTHENTICATED | 401 | Please sign in to continue. | No cookie, or the session expired |
| FORBIDDEN | 403 | You don't have access to this page. | A normal user calls an admin route |
| NOT\_FOUND | 404 | We couldn't find what you were looking for. | Unknown route or record |
| TENDER\_NOT\_FOUND | 404 | This tender doesn't exist or was removed. | Wrong tender id |
| OTP\_INVALID | 400 | The code is wrong or has expired. Request a new one. | Wrong code, or older than 10 minutes |
| OTP\_LOCKED | 429 | Too many wrong codes. Try again in 15 minutes. | 5 wrong codes in a row |
| RATE\_LIMITED | 429 | Too many requests. Please wait a minute and try again. | express-rate-limit; Retry-After header is set |
| CHANNEL\_EXISTS | 409 | This channel is already added. | A type that is already added and verified |
| PHONE\_TAKEN | 409 | This mobile number is already used by another account. | PATCH /me with a phone another user has (users.phone is unique) |
| CHANNEL\_CODE\_INVALID | 400 | That code didn't match. Check the latest message we sent. | Wrong channel verification code |
| FEEDBACK\_LINK\_INVALID | 410 | This link has expired. Open the tender in Nivida to give feedback. | Feedback token expired or changed |
| SIGNATURE\_INVALID | 401 | Invalid signature. | Webhook without a valid provider signature |
| SOURCE\_NAME\_TAKEN | 409 | A source with this name already exists. | Admin adds a duplicate source |
| JOB\_NOT\_DEAD | 409 | Only failed jobs can be replayed. | Replay on a job that is not dead |
| UNSUBSCRIBE\_LINK\_INVALID | 400 | This unsubscribe link is not valid. You can turn off alerts in Settings. | Unsubscribe token with a bad signature or an unknown channel |
| INTERNAL\_ERROR | 500 | Something went wrong on our side. Please try again in a few minutes. | Anything unexpected (details only in logs) |

A.3 to A.6 list the endpoints. Each block shows the request, the success response and the errors that endpoint can return besides 500\.

## Accounts

### POST /auth/otp/request

Sends a 6-digit code to the email. Public. Rate limit 5 per email per hour and 20 per IP per hour. The response is the same whether the email exists or not, so nobody can find out who uses Nivida.

```
Request
{ "email": "owner@sharmabuilders.in" }       email: string, required, valid email, max 254

202 Accepted
{ "message": "If this email can sign in, we have sent a 6-digit code.", "expires_in": 600 }

Errors
422 VALIDATION_ERROR   "Enter a valid email address."
429 RATE_LIMITED       "Too many codes requested. Try again after an hour."
```

### POST /auth/otp/verify

Checks the code and starts a session. A new user is created on the first successful login, with is\_new \= true so the app opens onboarding.

```
Request
{ "email": "owner@sharmabuilders.in", "code": "482913" }     code: string, 6 digits

200 OK   (Set-Cookie: nv_session=...; HttpOnly; Secure; SameSite=Lax; Max-Age=604800)
{ "user": { "id": 812, "email": "owner@sharmabuilders.in", "name": null, "role": "user" },
  "is_new": true }

Errors
400 OTP_INVALID        "The code is wrong or has expired. Request a new one."
422 VALIDATION_ERROR   "The code must be 6 digits."
429 OTP_LOCKED         "Too many wrong codes. Try again in 15 minutes."
```

### POST /auth/logout

204 No Content   (cookie cleared)

```
Errors
401 UNAUTHENTICATED    "Please sign in to continue."
```

### GET /me and PATCH /me

```
GET 200 OK
{ "id": 812, "email": "owner@sharmabuilders.in", "name": "Rakesh Sharma",
  "phone": "+919876543210", "role": "user", "created_at": "2026-12-18T06:10:00Z" }

PATCH request (all fields optional; null clears a field)
{ "name": "Rakesh Sharma", "phone": "+919876543210" }    name: 1 to 100 chars, trimmed
                                                          phone: Indian mobile; 9876543210,
                                                          919876543210 or +919876543210 are
                                                          accepted and stored as +919876543210
```

PATCH 200 OK  \-\> same shape as GET

```
Errors
401 UNAUTHENTICATED    "Please sign in to continue."
409 PHONE_TAKEN        "This mobile number is already used by another account."
422 VALIDATION_ERROR   "Enter a 10-digit mobile number."
422 VALIDATION_ERROR   "Enter your name." / "Name can be at most 100 characters."
```

### GET /me/business_profile and PUT /me/business_profile

The business paragraph and filters used for matching. Saving the profile ranks all open tenders again in a queue job, so new matches start within a minute. GET answers 404 NOT\_FOUND until the profile is saved for the first time.

```
PUT request
{ "description": "We are a Class A civil contractor in Dehradun doing road and building
                  work up to 5 crore.",                  string, 50 to 1000 chars, required
  "states": ["UK", "UP"],                                at least 1, state codes
  "min_value": 1000000, "max_value": 50000000,           optional, min <= max
  "types": ["tender"] }                                  tender | grant | auction | rfp; default ["tender"]
min_value and max_value: null or left out means no limit

200 OK
{ "description": "...", "states": ["UK","UP"], "min_value": 1000000, "max_value": 50000000,
  "types": ["tender"], "updated_at": "2026-12-18T06:15:00Z" }

Errors
401 UNAUTHENTICATED
404 NOT_FOUND          (GET, no profile saved yet)
422 VALIDATION_ERROR   "Write at least 50 characters about your business."
422 VALIDATION_ERROR   "Minimum value can't be more than maximum value."
```

### Alert channels

```
GET /me/channels  200
{ "items": [ { "id": 31, "type": "email", "address": "owner@sharmabuilders.in",
               "verified": true, "enabled": true, "timing": "instant" } ] }

POST /me/channels
{ "type": "whatsapp", "address": "+919876543210" }      type: email | whatsapp
201 Created -> { "id": 32, "type": "whatsapp", "verified": false, "enabled": false }
(a 6-digit code is sent on that channel; it works for 10 minutes and for 5 wrong tries)
Posting an unverified type again replaces its address and sends a new code (same id, 201).
At most 5 codes per user per hour.

POST /me/channels/32/verify   { "code": "551023" }
200 OK -> { "id": 32, "verified": true, "enabled": true }
```

DELETE /me/channels/32   204 No Content

PATCH /me/channels/32   { "enabled": false }        turn alerts on this channel off or on
                        { "timing": "daily" }       instant: at once | daily: one message at 08:00 IST
200 OK -> { "id": 32, "type": "whatsapp", "verified": true, "enabled": false, "timing": "instant",
            "unsubscribed_at": "2026-12-21T16:30:00Z", "unsubscribed_via": "settings" }

GET /me/channels also returns unsubscribed_at and unsubscribed_via (null while the channel is on).

Send enabled, timing or both; a body with neither answers 422. A new channel has timing instant.

Turning a channel off sets unsubscribed\_via = settings. Turning it off again keeps the first unsubscribed\_at and unsubscribed\_via. Turning it on clears both. Only a verified channel can be turned on; an unverified one answers 422 with the field message below. Another user's channel answers 404 NOT\_FOUND.

```
Errors
404 NOT_FOUND              "We couldn't find what you were looking for."
409 CHANNEL_EXISTS         "This channel is already added."
400 CHANNEL_CODE_INVALID   "That code didn't match. Check the latest message we sent."
422 VALIDATION_ERROR       "Enter a valid WhatsApp number."
422 VALIDATION_ERROR       "WhatsApp alerts are not available yet. Choose email."   (field type, until a provider is set up)
429 RATE_LIMITED           "Too many codes requested. Try again after an hour."   (POST)
422 VALIDATION_ERROR       "Verify this channel before turning alerts on."   (PATCH enabled: true, field enabled)
```

## Tenders and recommendations

### GET /recommendations

The user's feed, best match first. Only open and amended tenders are returned, and tenders the user marked not relevant are left out. With saved=true it lists the user's saved tenders instead: by closing date, soonest first, tenders without a date after them and closed ones last. A saved tender can have any status, and a score of 0 with no reasons when it does not fit the profile.

```
Query
?limit=20\&cursor=...\&state=UK\&min_value=1000000\&max_value=50000000\&closing_within_days=14\&saved=true
state, min_value, max_value, closing_within_days (1 to 365) leave out tenders where that value is not known

200 OK
{ "items": [
    { "tender_id": 90412, "title": "Construction of RCC road, km 12 to 18, Vikasnagar",
      "department": "PWD Uttarakhand", "state": "UK", "value": 2450000,
      "closing_at": "2027-01-06T11:00:00Z", "status": "open", "score": 0.87,
      "reasons": ["road work", "Dehradun district", "value in your range"],
      "documents_locked": false, "saved": false, "feedback": { "relevant": false, "reason": "wrong_area" } } ],
  "next_cursor": "eyJrIjotMC44NywiaWQiOjkwNDEyfQ" }
feedback is the user's latest answer, or null; reason can be null
state, value and closing_at can be null

Errors
401 UNAUTHENTICATED
422 VALIDATION_ERROR   "limit must be between 1 and 50."
```

### GET /tenders/{id}

```
200 OK
{ "id": 90412, "title": "...", "nit_number": "PWD/VKN/2026-27/114", "department": "PWD Uttarakhand",
  "state": "UK", "value": 2450000, "emd": 49000, "published_at": "2026-12-17T05:00:00Z",
  "closing_at": "2027-01-06T11:00:00Z", "status": "open",
  "tender_fee": 1000, "completion_period_days": 180, "bid_opening_at": "2027-01-07T06:00:00Z",
  "summary": "RCC road with side drains on the Vikasnagar to Kalsi stretch.",
  "eligibility": ["Class C or above", "3 similar works in 5 years"],
  "notable_points": [ { "title": "Site visit is mandatory",
      "detail": "Bids without a site visit certificate from the AE are rejected.", "page": 4 } ],
  "other_facts": [ { "label": "Defect liability period", "value": "3 years", "page": 9 } ],
  "low_confidence_fields": ["completion_period_days"],
  "documents": [ { "name": "NIT.pdf", "url": "https\://...", "protection": "readable" } ],
  "sources": [ { "portal": "uktenders.gov.in", "url": "https\://..." } ],
  "amendments": [ { "at": "2026-12-28T09:00:00Z", "change": "closing date moved to 6 Jan" } ],
  "saved": false, "feedback": null }

protection: readable | protected | password_supplied | login_required | failed. feedback has the shape of GET /recommendations. Every field except id, title, department, status and the lists can be null.

notable_points and other_facts can be empty lists. low_confidence_fields lists the fields the AI was less than 70 percent sure of, so the web app can mark them.

Errors
401 UNAUTHENTICATED
404 TENDER_NOT_FOUND   "This tender doesn't exist or was removed."
```

### PUT /tenders/{id}/save and DELETE /tenders/{id}/save

```
PUT     204 No Content   (saving twice is fine, it stays saved)
DELETE  204 No Content

Errors
401 UNAUTHENTICATED
404 TENDER_NOT_FOUND
```

### POST /feedback

Relevant or not relevant on a tender. The latest answer wins, so a user can change their mind. It is stored in feedback; a job then ranks the user's open tenders again. At most 60 answers per user per minute.

```
Request
{ "tender_id": 90412, "relevant": false, "reason": "wrong_area" }
   reason: optional, one of wrong_area | wrong_work | too_big | too_small | other

201 Created
{ "tender_id": 90412, "relevant": false, "recorded_at": "2026-12-18T07:02:11Z" }

Errors
401 UNAUTHENTICATED
404 TENDER_NOT_FOUND   "This tender doesn't exist or was removed."
422 VALIDATION_ERROR   "relevant must be true or false."
429 RATE_LIMITED       "Too many requests. Please wait a minute and try again."
```

### GET /f/{token} and POST /f/{token}

The one-tap feedback link inside a WhatsApp or email alert. No login is needed; the signed token carries user, tender and answer and is valid for 14 days. GET gives the data of a small confirm page and records nothing, because mail scanners open links; POST records the answer.

```
GET /f/eyJ1Ijo4MTIsInQiOjkwNDEyLCJyIjoxfQ.x9Fk...
200 OK
{ "tender_id": 90412, "title": "Construction of RCC road, km 12 to 18, Vikasnagar", "relevant": true }

POST /f/eyJ1Ijo4MTIsInQiOjkwNDEyLCJyIjoxfQ.x9Fk...
{ "reason": "too_small" }              optional, only used with a not relevant link; values as in POST /feedback
200 OK
{ "message": "Thanks, you will see more tenders like this.", "tender_id": 90412 }

Errors
410 FEEDBACK_LINK_INVALID   "This link has expired. Open the tender in Nivida to give feedback."
```

### GET /u/{token} and POST /u/{token}

The unsubscribe link in every alert email, and the target of the List-Unsubscribe header. No login is needed; the signed token carries the channel id and does not expire. GET shows the confirm page data. POST stops alerts. A POST with the body List-Unsubscribe=One-Click (sent by Gmail, Yahoo and others) stops the channel the token belongs to.

```
GET /u/eyJjIjozMn0.Hk2...
200 OK
{ "channel": { "type": "email", "address": "o***@sharmabuilders.in" },
  "already_unsubscribed": false }

POST /u/eyJjIjozMn0.Hk2...
{ "scope": "channel" }               scope: channel | all   (default channel)
200 OK
{ "message": "You won't get Nivida alerts on this email any more. You can turn them on again in Settings." }

Errors
400 UNSUBSCRIBE_LINK_INVALID   "This unsubscribe link is not valid. You can turn off alerts in Settings."
```

With scope all the message is "You won't get Nivida alerts any more. You can turn them on again in Settings."

Unsubscribing twice is fine and returns the same 200.

### POST /me/feedback/reset

204 No Content   (all relevant / not relevant answers are cleared; matching goes back to profile only; saved tenders stay)

```
Errors
401 UNAUTHENTICATED
```

## Webhooks

Not built yet: no provider is chosen. Called by the providers, not by our frontend. Both check the provider signature before doing anything and always answer fast; the real work goes into the queue.

```
POST /webhooks/whatsapp     header X-Hub-Signature-256: sha256=...
POST /webhooks/email        header X-Provider-Signature: ...

Body: provider format, kept as-is in webhook_events for 30 days.
We read delivery status (sent, delivered, read, failed) and button replies.
WhatsApp: a STOP reply (stop, unsubscribe, band karo) or the "Stop alerts" button unsubscribes that channel.
Email: a spam complaint event unsubscribes that email channel (unsubscribed_via = spam_complaint).
```

200 OK   { "received": true }      (also for events we ignore, so the provider does not retry)

```
Errors
401 SIGNATURE_INVALID   "Invalid signature."
```

## Admin

All admin routes need role \= admin. A normal user gets 403 FORBIDDEN on every one of them.

### Sources

```
GET /admin/sources   200
{ "items": [ { "id": 3, "name": "uktenders", "type": "website", "base_url": "https\://uktenders.gov.in",
               "schedule": "0 */2 * * *", "settings": { "table_selector": "#activeTenders", "row_selector": "tr", "fields": {...}, "pages": 3 },
               "status": "active", "next_run_at": "2026-12-18T08:00:00Z",
               "last_success_at": "2026-12-18T06:00:04Z",
               "last_run": { "status": "ok", "found": 41, "new": 6 } } ] }
last_run and last_success_at are null before the first run; next_run_at is null while paused.

POST /admin/sources
{ "name": "cppp", "type": "website", "base_url": "https\://eprocure.gov.in",
  "schedule": "30 */3 * * *", "settings": { "table_selector": "table.list", "row_selector": "tr", "fields": {...} } }
type: website | api_json    settings: optional object, default {}    schedule: 5-field cron, UTC
settings for type website: see collector.md, Website Plugin Settings
201 Created -> same shape as one item above, status "active"

PATCH /admin/sources/3   { "status": "paused" }       status: active | paused
200 OK -> updated source (turning a source on again sets next_run_at to its next scheduled time)

Errors
403 FORBIDDEN
404 NOT_FOUND
409 SOURCE_NAME_TAKEN   "A source with this name already exists."
422 VALIDATION_ERROR    "schedule must be a valid cron expression."
```

### GET /admin/sources/{id}/runs

```
GET /admin/sources/3/runs?limit=20&cursor=<next_cursor>     newest first
200 OK
{ "items": [ { "id": 7781, "started_at": "2026-12-18T06:00:00Z", "finished_at": "2026-12-18T06:00:04Z",
               "status": "ok", "detail": "ok", "found": 41, "new": 6, "error": null } ],
  "next_cursor": "..." }
status: ok | failed | blocked | layout_changed
detail: the classifier result (ok, rate_limited, js_required, blocked, captcha, layout_changed, error)
        or null; status is what it maps to (see collector.md, Handling Bot Detection)

Errors
403 FORBIDDEN
404 NOT_FOUND           (unknown source)
```

### Dead jobs

The newest 200, newest first. A replayed job gets all its attempts again.

```
GET /admin/dlq?topic=match.found   200
{ "items": [ { "id": 55120, "topic": "match.found", "attempts": 5,
               "last_error": "WhatsApp 131026: message undeliverable", "failed_at": "2026-12-18T05:41:00Z" } ] }

POST /admin/dlq/55120/replay
202 Accepted -> { "id": 55120, "status": "pending" }

Errors
403 FORBIDDEN
404 NOT_FOUND
409 JOB_NOT_DEAD   "Only failed jobs can be replayed."
```

### GET /admin/metrics

A small JSON summary for the admin screen. The full numbers live in Prometheus (see [metrics-and-alerts.md](metrics-and-alerts.md)); this endpoint is only so the admin page does not need Grafana.

```
200 OK
{ "users": 214, "alerts_sent_24h": 1830, "alert_failure_rate_24h": 0.012,
  "queue_pending": 37, "dead_jobs": 2, "sources_failing": ["gem"], "ai_cost_today_rupees": null }
```

The failure rate is failed / (sent + failed) alerts of the last 24 hours, 0 when there were none. A source is failing when its last run was not ok. ai\_cost\_today\_rupees is null until the cost is stored per day; the running total is in Prometheus.

### Health and metrics

```
GET /health    public    200 { "status": "ok", "db": "ok", "version": "1.4.0" }
                          503 { "status": "down", "db": "error" }  when the DB check fails
GET /metrics   internal  Prometheus text format, only reachable from the monitoring network
```
