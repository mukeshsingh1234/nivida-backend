# Nivida - Duplicate Detection: Tech Discovery

This is a discovery, not a final design. The processor already marks duplicates (the identify stage of the [processor](modules/processor.md)), but we have not yet measured how well any method works on real Uttarakhand tenders. This document sets out the problem, the options we looked at, how we will test them, and the approach we will start with.

## The problem

The same work is often published on more than one portal, and the copies never match exactly. A real looking pair:

```
uktenders.gov.in   NIT PWD/VKN/2026-27/114
                   "Constrn. of RCC road km 12-18, Vikasnagar-Kalsi motor marg"
                   Est. cost: 24.5 Lakh      Closing: 06-01-2027 11:00

eprocure.gov.in    Tender ID 2026_PWD_812733_1
                   "Construction of R.C.C. Road from km 12 to 18 on Vikasnagar Kalsi Marg"
                   Value: 2450000            Closing: 06/01/2027 11:00 AM
```

If we miss this, the user gets two alerts for one job, which is annoying. The opposite mistake is worse: if we merge km 12 to 18 with km 18 to 24 on the same road, the user never hears about the second job at all. So when the system is unsure, it should keep the tenders separate, and our target puts precision above recall.

## Cases we have to handle

| Case | Example | Should we merge? |
| :---- | :---- | :---- |
| Same portal, seen again | Next scrape of uktenders returns the same NIT | Yes, by the portal's own ID |
| Cross-portal copy | uktenders and CPPP publish the same work | Yes, link both sources to one tender |
| Re-tender | Same work published again after no bids, new NIT and new dates | No, it is a new tender, but we link it to the old one |
| Similar but different | Same template, department and dates, but a different piece of work: km 12-18 vs km 18-24, Kalsi vs Sahiya, Lot 1 vs Lot 2 | No. Each one is its own tender; see C.2.1 |
| Corrigendum | Closing date or value changed on the same NIT | Not a duplicate; handled as an amendment (see the [processor](modules/processor.md#amendment-flow)) |

### Similar but different tenders

This is the hardest case, and the one where a wrong answer costs the user a job. Departments often publish one template for many villages or road stretches on the same day: same department, same value, same closing date, same EMD, and a title that changes by one or two words. Trigram and embedding similarity will score such a pair at 0.9 or more, so similarity alone can never be the reason two tenders are merged. What tells them apart is a small set of fields that say which piece of work it is. We call these the identity of the tender.

The identity fields, in the order we trust them:

| Identity field | Example | How we compare it |
| :---- | :---- | :---- |
| Work code or NIT number | PWD/VKN/2026-27/114 | Exact match after removing spaces, slashes and case |
| Location | Village Kalsi, Ward 12, Chakrata block, km 12-18 | Extracted into separate fields. Village and block names are matched to the LGD (Local Government Directory) code for that district, so Kalasi, Kalsi and the Hindi spelling are one place. A km range is kept as two numbers. |
| Lot or package | Lot 2, Package B, Group-3 | Number only |
| Scope and quantity | 1.2 km road, 40 handpumps, 2 classrooms | Number and unit; within 5% counts as the same |
| Scheme and year | PMGSY Phase III, 2026-27 | Cleaned scheme name and financial year |

Each identity field gives one of four answers when we compare a pair, and the answer decides what happens next:

```
* **Conflict:** both tenders have the field and the cleaned values are different. They are two tenders and are never merged, whatever the similarity score. km 12-18 against km 18-24, Kalsi against Sahiya, Lot 1 against Lot 2.
* **Match:** both have it and it is the same. This supports a merge but does not decide it alone; two different works can share a village.
* **Missing:** one side does not state it, which is common because CPPP cuts long titles. This is neither proof nor conflict, so the pair goes on to scoring, and a score between 0.75 and 0.90 goes to admin review.
* **Overlap:** one tender lists Kalsi, Sahiya and Lakhwar and the other lists only Kalsi. It can be a part copy or a separate lot of the same scheme, so it is never merged automatically and always goes to admin review.
```

This is why a different village name on its own is not enough. Two spellings of the same village are not a conflict once both map to the same LGD code, and a tender for a group of villages is not a different work from a copy that lists only one of them. A real conflict needs both sides to name a place, and the places must be different after cleaning. The same reasoning applies to km ranges: km 12-18 and km 12 to 18 are equal, km 12-18 and km 15-18 overlap, and km 12-18 and km 18-24 conflict.

Some pairs we will see, and what the rules do with them:

| Pair | Identity fields | Result |
| :---- | :---- | :---- |
| RCC road km 12-18, Vikasnagar-Kalsi (uktenders) and R.C.C. Road from km 12 to 18, Kalsi Marg (CPPP) | Same road, same km range | Same tender, merged if the score is 0.90 or more |
| Handpump repair, Kalsi and Handpump repair, Sahiya, same department, value and closing date | Village conflicts | Two tenders |
| Road repair at Kalasi and road repair at Kalsi | Same LGD village code | Same place; the rest of the fields decide |
| Lot 1 and Lot 2 of the same school building scheme in Chakrata block | Lot conflicts | Two tenders |
| Road repair Kalsi, Sahiya, Lakhwar and road repair Kalsi | Village overlaps | Admin review |
| Same work, one title has no village at all | Village missing on one side | Scored; 0.75 to 0.90 goes to admin review |

Every pair the admin decides is saved as a labelled pair, so this list of cases will grow from real data during the discovery in C.4 and the rules will be adjusted to match.

## Options we looked at

| Method | How it works | Good at | Weak at |
| :---- | :---- | :---- | :---- |
| Exact key | Match on (portal, tender ID) or a cleaned NIT number | Same-portal repeats; zero false merges | Misses every cross-portal copy |
| Fingerprint hash | Normalise title, department, value and date, then SHA-256 | Fast; one index lookup | One changed word breaks it |
| Trigram similarity | pg\_trgm similarity() on normalised titles, with a GIN index | Spelling and short forms (Constrn., R.C.C.); already in Postgres | Cannot tell km 12-18 from km 18-24 |
| MinHash / LSH | Shingles plus locality sensitive hashing | Very large volumes | Too much setup for about 1,000 tenders a day |
| Embedding cosine | pgvector distance between title and summary embeddings | Same meaning, different words, Hindi and English | Costs an API call; can over-merge similar works |
| Document hash | SHA-256 of the attached NIT PDF | Exact proof when both portals host the same file | Portals often re-export or stamp the PDF |
| Field rules | Value within 1%, closing time within 1 hour, same district | Cheap filters that cut false merges | Needs clean extracted fields |

No single method is good enough on its own. Trigram and embeddings find the copies, the field rules stop the wrong merges, and the exact key handles the easy majority before anything else runs.

## How we will test it

```
* **Data:** collect about 10,000 tenders over two weeks from uktenders, CPPP and GeM without merging anything.
* **Blocking:** only compare tenders in the same state, with closing dates within 2 days and values within 10% of each other. This brings millions of pairs down to a few thousand.
* **Labels:** we label 500 of those pairs by hand as duplicate or not, making sure the hard cases from C.2 are in the set.
* **Sweep:** run each method and the combined score over the labelled pairs at thresholds from 0.5 to 0.95 and plot precision and recall.
* **Target:** precision at least 0.98 and recall at least 0.90. If no threshold reaches both, precision wins.
```

## Proposed approach

We will start with a layered check inside the processor's dedupe stage. Each step is cheap and only the hard pairs reach the expensive ones.

```
1. Exact key       (portal, portal_tender_id) or cleaned NIT already seen  -> same tender, stop
2. Blocking        candidates = same state, closing +/- 2 days, value +/- 10%
3. Identity check  compare identity fields (C.2.1): a conflict -> not a duplicate, stop
                   an overlap -> keep separate, add to duplicate_candidates
4. Score           0.35 * trigram(title)
                 + 0.25 * cosine(embedding)
                 + 0.20 * key fields match (department, value, closing time)
                 + 0.20 * document hash match
5. Decide          score >= 0.90         -> merge, add as a new source of the same tender
                   0.75 <= score < 0.90  -> keep separate, add to duplicate_candidates for admin
                   score < 0.75          -> new tender
```

The weights and thresholds above are a starting guess and will be replaced by whatever the sweep in C.4 shows. Two small tables support this:

```
* **tender_sources:** (tender_id, source_id, external_id, url, first_seen_at, last_seen_at), built in migration 008. One tender can have many sources, so alerts and the tender page can show every portal it is on.
* **duplicate_candidates:** (tender_a, tender_b, score, reasons, status) where status is pending, merged or rejected. The admin decides these, and their answers become more labelled pairs for the next tuning round.
```

An alert is only sent once per tender, not per source, so a late cross-portal copy that gets merged does not send a second message.

## Results

| Method | Precision | Recall | Notes |
| :---- | :---- | :---- | :---- |
| Exact key only | to be measured | to be measured | Baseline |
| Trigram only | to be measured | to be measured |  |
| Embedding only | to be measured | to be measured |  |
| Layered (C.5) | to be measured | to be measured | Chosen if it meets the C.4 target |
