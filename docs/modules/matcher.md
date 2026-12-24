# Matcher Module

Part of the [High Level Design](../architecture.md). Code: `src/modules/matcher/`. The matcher consumes tender.created, tender.amended and feedback.received, and publishes match.found for the [notifier](notifier.md). It also serves the recommendations and feedback endpoints.

## Onboarding

At sign-up the user writes a paragraph about the business in their own words, for example: "We are a Class A civil contractor in Dehradun doing road and building work up to 5 crore." The user can also set hard filters (states, maximum value, work types) and choose alert channels. The paragraph is the main input for matching, so a user does not have to know category names.

## What is built now

No embedding model is chosen yet, so the matcher ranks with the score of Phase 2 below and a word comparison in the place of the vector similarity. The interfaces, tables and events stay the same when the vectors come.

* **Similarity (0 to 1):** the words of the business paragraph are compared with the tender's title, AI category, keywords and work description, without stop words and with light stemming (road, roads). Two shared words that name the kind of work give 1. General words such as construction, supply or repair count 0.3 and never make a match alone; a district name counts for the place, not for the work. Hindi words match only Hindi words.
* **Hard filters:** states, value range, type, not closed. A tender whose state or value is not known passes and gets a lower rule fit.
* **Threshold:** a tender with a score of 0.45 or more becomes a match (business\_profiles.match\_threshold).
* **Jobs:** tender.created and tender.amended compare one tender with every profile and publish match.found for each new match. Profiles are read 500 at a time; those that do not fit are handled with one query, so the time grows with the matches and not with the users. profile.saved and feedback.received rank all open tenders for one user and publish nothing, so saving a profile does not start a flood of alerts.
* **Changed tenders:** tender.amended also publishes match.found with kind amendment and the version number for every user who saved the tender or matched it before the change, also when it no longer fits them. Users who marked it not relevant are left out. A user it fits only since the change gets the alert of a new tender. A version without a change in words (processor's findChange) is told to nobody.
* **Feedback:** after 5 answers, the share of the tender's work terms that the user liked before adds up to 0.15, and the share of terms marked not relevant more often than relevant takes away up to 0.25. Answers do not lose weight with age yet.
* **Tender page and saved tenders:** GET /tenders/{id} and PUT, DELETE /tenders/{id}/save are routes of the matcher, because they show and change what the user did with a tender. The tender itself comes from the processor's public service (findTender, findTenders, findChange, listOpenTenders).

Not built yet: embeddings and the Rocchio update, the personal threshold, implicit signals (opened, ignored), filter suggestions, the LLM line that explains a match (reasons are facts from the tender instead).

## Phase 1: Vector Embedding Matching

An embedding model converts text into a vector (a list of numbers) that captures its meaning. Texts with similar meaning get vectors that are close together, even when they use different words, so "road construction contractor" is close to "bituminous road work in Uttarkashi". Matching works in four steps:

1. When the profile is saved, the paragraph is embedded and stored in business\_profiles.

2. Every new tender is embedded from its title, AI summary and key fields.

3. pgvector finds the business profiles nearest to the tender vector using cosine similarity, with an HNSW index for speed.

4. Profiles above a similarity threshold that also pass the user's hard filters become matches.

```mermaid
sequenceDiagram
    actor U as User
    participant W as Web app
    participant P as processor
    participant Q as Queue
    participant M as matcher
    participant E as Embedding API
    participant DB as PostgreSQL + pgvector
    participant N as notifier
    Note over U,N: Onboarding (once)
    U->>W: write business paragraph
    W->>M: PUT /me/business_profile (text, filters)
    M->>E: embed(text)
    E-->>M: profile vector
    M->>DB: save profile + vector
    Note over U,N: For every new tender
    P->>Q: tender.created (tender_id, version_no)
    Q->>M: deliver job
    M->>DB: nearest profiles (cosine)
    DB-->>M: top K profiles + similarity
    M->>M: filters + final score
    M->>Q: match.found (score, reason), one job per user
    Q->>N: deliver job
    N->>U: alert on chosen channel
```

*Sequence diagram - onboarding and matching a new tender*

## Why the Matcher Reads From a Queue

The matcher and the notifier are in the same scale plane: their work grows with the number of users, because one tender is compared with every profile and can turn into many alerts. The processor's work grows with the number of tenders. So the processor never calls the matcher directly. It publishes tender.created or tender.amended to the queue and moves on, and the matcher picks the job up when it has capacity.

* The queue is a buffer: if 500 tenders come in at once, or the user count grows, matching jobs wait in queue\_jobs and the processor keeps its own speed.
* The matcher can be scaled on its own signal (pending tender.created jobs) by running more parallel jobs, splitting one tender into batches of users, or moving to its own process, without touching the processor.
* Each job is idempotent: the matcher upserts into matches on the unique (user\_id, tender\_id), and the notifier uses its idempotency key, so a retried job never creates a second match or a second alert.

## Phase 2: Recommendation Algorithm

Similarity alone is not enough, so Phase 2 ranks matches with a combined score. Hard filters (state, value limit, deadline not passed, eligibility) remove unsuitable tenders first. The rest are scored:

```
final score = 0.55 x similarity            (profile vector vs tender vector)
            + 0.20 x rule fit              (work type, location, value range)
            + 0.15 x feedback affinity     (similar to tenders the user saved or opened)
            + 0.10 x freshness             (newer and more days left to bid)
            - penalty for similar tenders the user marked "not relevant"
```

Feedback (open, save, "not relevant") is stored for every match, and the weights are tuned from it; later a learning-to-rank model can replace the fixed weights. For each recommendation the LLM writes one line explaining why it fits the business. Quality is measured with the save rate, the open rate and precision of the top 10 recommendations.

## Recommendation Feedback Loop

Every alert asks the user whether the tender was useful, and the answer changes what that user receives next. The loop closes within minutes: feedback given on one alert already affects the ranking of the next tender.

**1\. Feedback in the alert.** Each alert has two actions: Relevant and Not relevant. In email they are links; in WhatsApp they are quick-reply buttons of the approved template; in the dashboard they are buttons on the tender card. After Not relevant the user can pick a reason in one tap. The reason is stored; so far every reason lowers similar work in the same way, and the rows below are the target:

| Reason | What the system learns |
| :---- | :---- |
| Wrong type of work (wrong\_work) | Lower similar work types for this user |
| Wrong location (wrong\_area) | Lower that state or district; suggest changing the location filter |
| Value too high / too low (too\_big, too\_small) | Narrow the value range used for ranking; suggest changing the filter |
| Other (other) | Lower similar tenders |

**2\. One tap, no login.** Email links carry a signed token (HMAC of user, tender, channel and answer, valid 14 days; the key is JWT\_SECRET with its own prefix), so one tap records feedback without signing in and the token cannot be changed to act for another user. A repeated tap updates the same feedback instead of adding a new one.

**3\. Implicit signals.** Opening the tender, saving it, or downloading documents count as weak positive signals; an alert ignored for 7 days counts as a weak negative. Explicit feedback always weighs more than implicit signals.

**4\. Storage and event.** Feedback is stored in the feedback table with user, tender, notification, channel, signal, reason and time, and the API publishes feedback.received. The Matching module consumes it.

**5\. How the recommendation improves.** Three things are updated for the user:

* **Feedback statistics:** counts of relevant and not relevant by work type, state, organisation and value band, with older feedback losing weight (half-life 60 days). These drive the feedback affinity and penalty terms of the score in the recommendation algorithm above.

* **Profile vector:** the vector is moved towards tenders marked relevant and away from tenders marked not relevant (Rocchio update): new \= normalize(original \+ 0.3 x average of relevant \- 0.15 x average of not relevant). It is always computed from the original paragraph vector, so the profile cannot drift away from what the business wrote.

* **Personal threshold:** if most alerts are marked not relevant, the user's match threshold rises so fewer, better alerts are sent; if most are relevant, it can relax slightly.

**6\. Safeguards.** Changes start only after 5 explicit feedbacks, each update is limited in size, and filter changes (location, value) are only suggested to the user, never applied silently. The user can reset learning from settings.

**7\. Measuring it.** Per user and overall: feedback rate, relevant rate of alerts, and top-10 precision, tracked weekly. A drop in the relevant rate after a change to weights or models shows a problem. When enough feedback exists, it becomes the training data for a learning-to-rank model.

```mermaid
flowchart LR
    A["1. Alert sent<br/>tender + why it fits<br/>buttons: Relevant / Not relevant"] --> B["2. User responds<br/>email link, WhatsApp quick reply<br/>or dashboard; optional reason"]
    B --> C["3. Feedback API<br/>verify signed token, save row,<br/>publish feedback.received"]
    C --> D["4. Update user model<br/>feedback stats, profile vector,<br/>user threshold"]
    D --> E["5. Next tender ranked<br/>feedback affinity + penalty<br/>in the combined score"]
    E --> F["6. Measure quality<br/>relevant rate, feedback rate,<br/>top-10 precision"]
    F -->|better alerts| A
```

*Recommendation feedback loop*

## Scoring and Feedback Functions (code)

```ts
function score(profile: Profile, tender: TenderView, stats: FeedbackStats): Score {
  // 0.55 similarity + 0.20 rule fit + 0.15 feedback affinity + 0.10 freshness - penalty
}

function updatedProfileVector(base: number[], liked: number[][], disliked: number[][]): number[] {
  // Rocchio: normalize(base + 0.3 * mean(liked) - 0.15 * mean(disliked)); needs >= 5 feedbacks
}

function signFeedbackToken(claim: FeedbackClaim, secret: string, now: Date): string    // HMAC-SHA256, 14 days
function verifyFeedbackToken(token: string, secret: string, now: Date): FeedbackClaim | undefined
```

## Inside the Module: POST /feedback

```mermaid
sequenceDiagram
    participant B as Browser
    box matcher module
    participant R as router
    participant MW as middleware
    participant S as service
    participant RE as repository
    end
    participant DB as PostgreSQL
    participant Q as Queue
    B->>R: POST /api/v1/feedback
    R->>MW: auth, validate body (zod)
    MW-->>R: ok / 401 / 422
    R->>S: giveFeedback(userId, input)
    S->>S: tender exists? (processor's public service)
    S->>RE: saveAnswer() in transaction
    RE->>DB: INSERT ... ON CONFLICT DO UPDATE
    S->>Q: publish feedback.received (same transaction)
    S-->>R: Result.ok(feedback)
    R-->>B: 201 Created
    Q->>S: later: job updates stats and ranks the open tenders again
```

*Router, middleware, service and repository for one feedback request*

The middleware stops bad requests before they reach the service: no cookie gives 401, a wrong body gives 422\. The feedback row and the feedback.received job are written in the same transaction, so we never count feedback that was not saved. Updating the user's stats and profile vector happens later in a job, which keeps the API response fast.

## Related

* Recommendations, tenders and feedback endpoints: [API contracts](../api-contracts.md)
* Matcher metrics (matches, feedback, relevant ratio): [metrics and alerts](../metrics-and-alerts.md)
