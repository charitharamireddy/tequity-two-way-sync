# Two-way sync: Salesforce ↔ Tequity portal

Customer and contact records stay the same in both systems within 30 seconds, every edit is kept in history, and nothing is lost through duplicates, late webhooks, loops or a 6-hour Salesforce outage.

**20 edits/s**assumed peak: 15 Salesforce + 5 portal

**90 calls/s**our budget under the 100/s cap

**1–2 s**normal sync time (30 s worst case)

**21.2 min**backlog drain after a 6-hour outage

## System architecture

Salesforce → TequityTequity → SalesforceTakes a rate-limit token

## How a change moves

Calls Salesforce, takes a rate-limit tokenOne Postgres transactionSalesforce unreachableOther step

## 1Assumptions and questions

| Assumption | Question we’d ask the client |
| --- | --- |
| Peak 20 edits/s | What is the real peak, and how much comes from each side? |
| Changed fields only | Does a webhook carry the full record? If yes, we count a field as changed only when it differs from what Salesforce last held. |
| Portal time and actor | Time is the Postgres `clock_timestamp()`; actor is the logged-in session, not `editedBy`. |
| Dedicated integration user | Is our Salesforce user used only by this sync? We use it to spot echoes. |
| Changed-since query (API) | Can we list records with `LastModifiedDate ≥ T`, 2,000 per call? |
| Upsert by external ID (API) | Can we store `Portal_Id__c` on Salesforce records so retried creates don’t duplicate? |
| Salesforce wins ties | Which side wins two edits in the same millisecond? |
| Clocks agree within 1 s | How closely is Salesforce’s clock synced with ours? |

## 2Systems and interfaces

**One codebase, two processes** (diagram above). The web process never calls Salesforce; the worker is the only caller, so one rate limiter covers every call. The only thing that crosses between them is **outbox rows**: record id, operation, field names and priority.

| Interface | Shape |
| --- | --- |
| Webhook in | `POST /webhooks/salesforce`, HMAC-signed. We add `portalId`, so the echo of a portal-created record can be matched before we know its Salesforce id. |
| Portal save | `PATCH /api/contacts/{id}` with the changed fields. Returns 409 if the field changed since the user loaded it. |
| Salesforce out | Upsert by `Portal_Id__c`, update with only the changed fields, changed-since query. |

## 3Subproblems, in build order

1. **Per-field merge with history**: riskiest, since every path depends on it.
2. **Inbound**: verify, remove duplicates, handle late webhooks.
3. **Outbound**: durable calls within the rate cap.
4. **Loop prevention**: needed once both paths exist.
5. **Creates and ID mapping**: no duplicate records.
6. **Outage recovery**: circuit breaker, reconciler, drain.
7. **Monitoring**: three numbers and alerts.

## 4The data we store

| Table | Purpose |
| --- | --- |
| `customers`, `contacts` | Current values the portal shows, plus `sf_id`. |
| `field_state` | One row per field: who currently wins (ordering key) and `sf_value`, what Salesforce holds. |
| `field_history` | Every edit ever: value, who, when, outcome. Never updated or deleted. |
| `inbound_events` | Every webhook, keyed by `event_id`. |
| `outbox` | Salesforce calls we still owe. Survives restarts and outages. |
| `sync_state` | Reconcile watermark, outage start time. |

## 5Inbound path: webhook → Postgres

Shown in row 2 of *How a change moves*: verify signature, insert `event_id`, lock the row, handle an echo (§9) or merge each field, queue a job only if Salesforce differs, commit and return 200.

All in one transaction. Any error rolls back and returns 5xx, so Salesforce re-sends it safely.

## 6Outbound path: portal edit → Salesforce

Shown in row 1 of *How a change moves*: one transaction saves the value, history and outbox job; the worker skips fields Salesforce already holds, takes a token and calls Salesforce.

| Response | What we do |
| --- | --- |
| 2xx | Mark done, set `sf_value`. |
| 429 | Pause the whole limiter, then refill slowly from 45/s. Job kept. |
| 5xx / timeout | Retry with backoff 1, 2, 4… 60 s. After 5 failures, open the circuit breaker. |
| 4xx | Mark failed and show “not synced” on the record. The edit stays. |

## 7When both sides change the same record

We decide **per field**, never per record, so edits to different fields both survive. For the same field, the higher **ordering key** wins and the loser stays in history as *superseded*.

**Ordering key** = (`changed_at`, source rank, tiebreak id)\
Webhook: `changed_at` = `occurredAt`. Portal save: `changed_at` = Postgres `clock_timestamp()` after locking the row. Exact ties: Salesforce wins.

Example: finance sets city = Noida at 11:10:00.000, sales sets city = Pune at 11:10:00.400. Pune wins; Noida stays in history.

## 8Duplicate and out-of-order webhooks

**Duplicate**\
`event_id` is the primary key of `inbound_events` and is the first insert. If it already exists, we change nothing and return 200.

**Out of order**\
A webhook older than the stored ordering key goes into history as *superseded*. The current value doesn’t change. Each field is judged on its own.

## 9Stopping the sync loop

**Rule**\
A webhook from our integration user is an **echo**. It never changes the current value; it only updates `sf_value`. The worker sends a field only while current value ≠ `sf_value`. Once Salesforce holds our value, nothing more is sent.

Example: finance sets Noida, we send it, the echo says Noida, so `sf_value` = current and the loop ends.

## 10The 6-hour Salesforce outage

**Rule**\
**On disk:** every portal save stays as a pending outbox job, so restarts lose nothing. The circuit breaker stops retries and sends one probe every 30 s.\
**Recovery:** first the reconciler fetches records Salesforce changed since the outage began (recovering lost webhooks), then the worker drains the outbox, live edits first.

| Step | Arithmetic | Result |
| --- | --- | --- |
| Outage length | 6 h × 3,600 | 21,600 s |
| Portal backlog | 5 edits/s × 21,600 s | 108,000 calls |
| Reconcile queries | (15 × 21,600) ÷ 2,000 per page | 162 calls |
| Rate left for backlog | 90 budget − 5 live | 85 calls/s |
| Drain time | 108,162 ÷ 85 = 1,272.5 s ÷ 60 | ≈ 21.2 min |

## 11Three numbers we watch

| Number | Normal | Call someone when |
| --- | --- | --- |
| Age of oldest pending outbox job | \< 5 s | > 60 s for 5 min |
| Time since last webhook | seconds | > 5 min in business hours |
| Salesforce error rate (429 + 5xx) | \< 0.5% | > 5% for 5 min |