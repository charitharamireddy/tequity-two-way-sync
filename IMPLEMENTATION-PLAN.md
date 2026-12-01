# Implementation plan: two-way sync (Salesforce ↔ Tequity portal)

**Source of truth:** [`design-document-v2.html`](design-document-v2.html). Every rule in the code must match a rule in that document. If the code needs a rule the document doesn't have, update the document first, then the code.

**How we work**
- Build **one subtask at a time, in order.**
- For each subtask: build → write its tests → all tests pass (`npm test`) → commit → tick its box below.
- Don't start the next subtask until the current one is ticked.
- Commit messages say **what we decided**, not just what changed. For example: `merge: Salesforce wins exact ties`.

---

## Progress

- [x] 0. Project setup
- [x] 1. Database schema
- [x] 2. Merge engine (pure logic)
- [x] 3. Applying a merge to the database
- [x] 4. Inbound webhook endpoint
- [ ] 5. Portal save API
- [ ] 6. Fake Salesforce
- [ ] 7. Token-bucket rate limiter
- [ ] 8. Outbox worker
- [ ] 9. Echo and loop prevention
- [ ] 10. Circuit breaker and restart durability
- [ ] 11. Reconciler
- [ ] 12. Drain and priority
- [ ] 13. Monitoring numbers
- [ ] 14. End-to-end scenario and demo

---

## Tech stack

| Item | Choice |
|---|---|
| Language | **Plain JavaScript (ES modules) on Node.js 20+**, with JSDoc types for some type safety. ⚠ The brief asks for TypeScript; this is a deliberate choice, recorded in the README. Development uses Node 22 (`.nvmrc`). |
| Database | **PostgreSQL**, behind a small `Db` interface (`query`, `transaction`) |
| Database driver | `pg` against a local Postgres (`DATABASE_URL`) for development. **PGlite** (Postgres compiled to WebAssembly, installed by `npm install`) for tests and the one-command demo, because the brief says the demo must run with **Node.js alone**. It's the same SQL in both. |
| HTTP | Node's built-in `http` module (no framework needed) |
| Tests | Node's built-in test runner (`node --test`). No extra test framework. |
| Time | A `Clock` interface, so tests can use a fake clock and never sleep |

**Demo-only difference, to note in the README:** PGlite allows only one process to open the database. So the demo runs the web and worker roles in one Node process, and they still communicate **only through the outbox table**, as in the design (§2).

---

## Constants (one file: `src/config.js`)

All taken from design v2. Tests and demo may override them; for example, the demo uses a low cap so the waiting is visible.

| Constant | Value | Design reference |
|---|---|---|
| Rate budget | 90 tokens/s | §6, diagram |
| Bucket size | 10 | diagram |
| After a 429 | pause for `Retry-After` (5 s if missing), resume at 45/s, back up to 90 | §6 |
| Backoff on 5xx / timeout | 1, 2, 4 … 60 s | §6 |
| Circuit breaker opens after | 5 failures in a row | §6 |
| Probe interval while open | 30 s | §10 |
| Reconcile page size | 2,000 records | §1, §10 |
| Worker poll fallback | every 1 s (NOTIFY wakes it sooner) | diagram |
| Job lease (`locked_until`) | 60 s | *not in v2, see D2* |
| Reconcile overlap | outage start − 5 min | *not in v2, see D2* |
| Integration user | `sync.integration@client.example` | §1, §9 |

---

## Decisions to make before coding

**D1: Echo rule (decide before subtask 9).** Design v2 §9 says: *"A webhook from our integration user is an echo."* An earlier review proposed a stricter rule:
- an echo must also **match `outbox.sent_values`** for that field, sent within the last 10 min;
- **repair sends are capped** at 3 per field in 10 min, then we stop and alert.

The reason for the stricter rule: if Salesforce automation reformats a value we sent (e.g. a phone number), v2's rule makes us re-send our format forever.
- **Option A:** keep v2 as it is.
- **Option B:** adopt the stricter rule, and update §9 of the design first.

**D2: Rules needed for correctness that v2 doesn't state.** Add them to the design document, or keep them as implementation detail:
1. The reconciler counts a Salesforce field as changed **only if it differs from `sf_value`**. Without this, a queued portal edit made during the outage can be overwritten.
2. The reconciler also runs **every 15 min** as a safety net.
3. A contact that names an unknown customer creates a **placeholder customer**. A contact's create job waits until its customer has an `sf_id`.
4. `outbox.locked_until` lease, so a job is reclaimed if the worker crashes mid-call. `outbox.priority`: live jobs before backlog.

---

## Folder layout

```
src/
  config.js            constants above
  clock.js             real and fake clock
  db/                  index.js (Db interface), pglite.js, pg.js, migrate.js, migrations/*.sql
  merge/               orderingKey.js, mergeField.js (pure), applyChange.js (database)
  inbound/             webhook handler: verify, validate, dedupe
  portal/              save handler
  outbound/            tokenBucket.js, worker.js, circuitBreaker.js
  sync/                echo.js, convergence.js
  reconcile/           reconciler.js
  monitoring/          metrics.js
  app.js               wires the web and worker roles together
fake-salesforce/       server.js, store.js, faults.js
demo/run.js            npm run demo
test/                  *.test.js, mirrors src/ (one test file per module)
test-support/          shared test helpers (kept outside test/ so the runner doesn't treat them as tests)
```

---

## Subtasks

### 0. Project setup ✅
- **Goal:** a project that installs and runs tests.
- **Built:**
  - `package.json` (ES modules, `engines: node >=20`), scripts `test` and `migrate`.
  - `.nvmrc` (22), `.gitignore`, `src/config.js` (frozen constants plus `makeConfig` overrides), `src/clock.js` (`systemClock`, `FakeClock`).
- **Tests** (`test/setup.test.js`, 7 tests):
  - [x] Running on Node 20 or newer.
  - [x] The config values match design v2, and bucket + refill ≤ 100.
  - [x] The config can't be changed at runtime; overrides don't change the defaults.
  - [x] The fake clock moves only when told, and never backwards.
- **Done when:** `npm install && npm test` passes from a fresh clone. ✅
- **Commit:** `setup: plain JavaScript (ESM) on Node 20+, node:test, injectable clock`

### 1. Database schema · design §4 ✅
- **Goal:** the 7 tables: `customers`, `contacts`, `field_state`, `field_history`, `inbound_events`, `outbox`, `sync_state`.
- **Built:**
  - `src/db/migrations/001_initial_schema.sql`.
  - `migrate.js`: each file runs in a transaction and is recorded in `schema_migrations`; running it again is safe. Also `npm run migrate`.
  - The `Db` interface (`query`, `exec`, `transaction`, `close`) with PGlite and `pg` drivers.
- **Rules the schema enforces itself:**
  - unique `sf_id`;
  - `event_id` primary key (the duplicate rule);
  - `field_history` is append-only (a trigger blocks UPDATE, DELETE and TRUNCATE);
  - only the brief's fields can be stored;
  - at most one `pending` and at most one `in_flight` outbox job per record.
- **Tests** (`test/db/schema.test.js`, 20 tests):
  - [x] The schema applies to an empty database; running it again changes nothing.
  - [x] A duplicate `sf_id` (customer or contact) is rejected. Many portal records can have no `sf_id` yet.
  - [x] A duplicate `event_id` is rejected.
  - [x] History rows can't be updated, deleted or truncated.
  - [x] Unknown fields are rejected; `field_state` must point to a real history row.
  - [x] Outbox rules: one pending, one in-flight; done jobs unlimited; at least one field.
  - [x] A failed transaction leaves nothing behind.
  - [x] Data on disk survives closing and reopening the database (the base for the restart test in subtask 10).
  - [ ] The same suite on real Postgres: set `TEST_DATABASE_URL` (⚠ that database is wiped). **Not run yet**, because no local Postgres is installed.
- **Notes for later subtasks:**
  - **Subtask 8:** because of the one-pending-job index, a failed in-flight job that goes back to `pending` must **merge** into an existing pending job for the record, not insert a second one.
  - **Subtask 9:** for `contact.customer_id`, the current value is our customer UUID, but Salesforce holds its own account ID. Translate the IDs before comparing with `sf_value`.
  - **If D1 = B:** add `repair_count` and `repair_window_start` in migration `002`.
- **Commit:** `db: schema with append-only history, one pending/in-flight job per record`

### 2. Merge engine (pure logic, no database) · design §7, §8 ← riskiest, built first ✅
- **Goal:** given the stored ordering key and an incoming change, return `applied`, `superseded` or `duplicate`.
- **Built:**
  - `src/fields.js`: the brief's field list, one place.
  - `src/merge/orderingKey.js`: `makeKey`, `compareKeys`, `toMillis`. Times are cut to whole milliseconds, never rounded.
  - `src/merge/mergeField.js`: `decideField`, `decideChange`, `applyToState`.
- **Decisions made while building** (record these in the design document):
  - **Portal tiebreak = the microsecond database timestamp**, not the history row ID as planned. History rows can't be updated, so the ID isn't known before the outcome is decided. The timestamp is taken after the row lock, so a later save always sorts higher. That's the same guarantee.
  - **eventIds are compared in natural order**, so `evt_1001` beats `evt_999` (plain text order would get this wrong).
  - **`duplicate` outcome:** the same key, or the same millisecond, source and value (Salesforce re-sending a change with a new eventId). The current value doesn't change, but the history row is still written.
- **Tests** (`test/merge/mergeField.test.js`, 15 tests):
  - [x] A newer change wins.
  - [x] An older change is `superseded`.
  - [x] Exact tie: Salesforce wins.
  - [x] Salesforce-vs-Salesforce tie: the higher `eventId` wins (compared as numbers).
  - [x] Portal-vs-portal in the same millisecond: the later microsecond timestamp wins.
  - [x] Different fields are decided independently (city = Noida from the portal and the phone from `evt_1001` both survive).
  - [x] A late webhook can lose on phone and win on email.
  - [x] The same result in every arrival order: all **24** orders of the brief's scenario, and all 6 orders of a same-millisecond tie.
  - [x] Bad input is refused.
- **Commit:** `merge: per-field ordering key; Salesforce wins exact ties; natural eventId order`

### 3. Applying a merge to the database · design §7 ✅
- **Goal:** `applyChange()` in one transaction: lock the record row, add history, update `field_state` and the current value if the change wins.
- **Built:** `src/merge/applyChange.js`.
  - `applyChange(db, change)` opens its own transaction.
  - `applyChangeInTx(tx, change)` runs inside the caller's transaction (the webhook handler will use it).
  - Portal time comes from `clock_timestamp()` after `SELECT … FOR UPDATE`. A portal change that brings its own time is refused.
  - It doesn't touch `sf_value`; subtask 9 owns that.
- **Tests** (`test/merge/applyChange.test.js`, 13 tests):
  - [x] An applied change updates the record column, `field_state` and history.
  - [x] The brief's scenario: Pune → Noida (portal) → phone (`evt_1001`). City stays Noida, and the history answers "who changed the city".
  - [x] A late `evt_0999` is superseded for phone and applied for email.
  - [x] Every change adds exactly one history row per field (applied, superseded and duplicate).
  - [x] Portal time comes from the database clock; the tiebreak is a microsecond timestamp.
  - [x] Concurrent changes to different fields all survive; concurrent changes to the same field leave one winner, with every edit in history.
  - [x] An error rolls back everything, including when the caller's outer transaction fails.
  - [x] An unknown record or invalid input writes nothing.
  - [ ] Real concurrency on Postgres (`TEST_DATABASE_URL`). PGlite runs transactions one at a time, so there the row lock isn't really challenged. **Not run yet.**
- **Notes for later subtasks:**
  - **Subtask 4:** `field_history.event_id` references `inbound_events`, so the webhook handler must insert the event row **before** calling `applyChangeInTx` (the design already says it is the first insert).
  - **Subtask 11:** reconciled changes have no eventId. Decide on a synthetic one (e.g. `reconcile:<sf_id>:<LastModifiedDate>`) stored in `inbound_events`, and use it as the tiebreak.
- **Commit:** `merge: apply in one transaction with row lock; portal time from Postgres clock`

### 4. Inbound webhook endpoint · design §5, §8 ✅
- **Goal:** `POST /webhooks/salesforce`: verify the HMAC, validate, insert `event_id` first, find or lock the record (by `sf_id` or `portalId`), merge each field, commit, return 200.
- **Built:**
  - `src/inbound/signature.js`: `sign` and `verifySignature`. Header `X-Signature: sha256=<hex>`, compared in constant time.
  - `src/inbound/payload.js`: `parseWebhook` checks the body and maps webhook names to our columns.
  - `src/inbound/webhookHandler.js`: `handleWebhook`. The steps after the checks run in one transaction.
  - `src/server.js`: Node `http` server with `POST /webhooks/salesforce`; 404, 405 and 413 (body over 1 MB).
- **Decisions made while building** (record these in the design document):
  - **Webhook field names are camelCase, as in the sample:**
    - contact: `fullName`, `phone`, `email`, `city`, `owner`, `customerId`;
    - customer: `name`, `status`, `owner`;
    - `objectType`: `Customer` or `Contact`.
  - **`customerId` in a webhook is the customer's Salesforce ID.** We store our own customer ID. An unknown customer gets a placeholder (`is_placeholder = true`), which becomes a normal customer when its own webhook arrives.
  - **Record lookup order:** `sf_id`, then `portalId` (which links our record to its new `sf_id`), then create a new record.
  - **`last_webhook_at` is updated by every authenticated webhook, duplicates included,** because it measures whether webhooks are arriving (§11).
  - **A webhook's `result`** is `applied`, `superseded`, `duplicate`, or `mixed` (some fields won and some lost).
- **Open questions:**
  - **An unknown field gives 400, so Salesforce won't re-send.** That follows "no other fields", but if Salesforce ever adds a field, we'd lose the known fields in the same webhook. An alternative is to ignore unknown fields and log them.
  - **A `portalId` already linked to a different `sf_id` gives 400.** That needs a person to look at it, so it should also raise an alert (subtask 13).
- **Tests** (`test/inbound/webhook.test.js`, 17 tests, over real HTTP):
  - [x] Bad, missing or tampered signature → 401. Nothing stored.
  - [x] Invalid payload (10 cases: not JSON, missing ID, wrong object, bad time, unknown field, wrong type …) → 400. Nothing stored.
  - [x] A new Salesforce contact is created, with history linked to the event and the raw payload kept.
  - [x] **Duplicate `evt_1001` → 200 `duplicate`, nothing changes** *(brief demo check 1)*.
  - [x] Two copies of the same event arriving together → applied once.
  - [x] **A late `evt_0999` (phone, 11:20) after `evt_1001` (11:30:04) → superseded, kept in history** *(brief demo check 2)*.
  - [x] An update arriving before its create: the create fills in only the newer fields.
  - [x] A database error → 500 and a full rollback (the event row too). The re-sent event is then applied normally.
  - [x] A contact naming an unknown customer → placeholder customer, filled in later (same row) *(D2.3)*.
  - [x] `portalId` links a portal-created record (no duplicate); an already-linked `portalId` → 400.
  - [x] `last_webhook_at` is updated; 404, 405 and 413 behave correctly.
- **Still to do in subtask 9:** echo detection (`changedBy` = integration user), `sf_value` updates, and queuing an outbox job when Salesforce differs from our value. Until then, a webhook from the integration user is merged like any other.
- **Commit:** `inbound: HMAC check, dedupe on event_id first, per-field merge, 5xx on failure`

### 5. Portal save API · design §2, §6
- **Goal:** `PATCH /api/contacts/{id}`:
  - actor from the session; `changed_at` = `clock_timestamp()` after the row lock;
  - per-field version check;
  - value, history and outbox job in one transaction, followed by `NOTIFY`.
- **Tests:**
  - [ ] The save writes the value, a history row and an outbox job, or none of them on error.
  - [ ] A stale version → 409 with who changed it and when.
  - [ ] `editedBy` in the body is ignored; the session actor is used.
  - [ ] A listener receives `NOTIFY` only after commit (nothing on rollback).
- **Commit:** `portal: transactional outbox; actor from session; 409 on stale edit`

### 6. Fake Salesforce · design §2 (interfaces), brief: "fake CRM"
- **Goal:** an HTTP server we control.
- **Build:**
  - Upsert by `Portal_Id__c`.
  - Partial update.
  - Changed-since query, paged.
  - Sends webhooks to our endpoint, including echoes with `changedBy` = integration user.
  - Faults that can be switched on: `down`, `429 + Retry-After`, `5xx`, `4xx validation`, send a webhook twice, reorder webhooks, drop webhooks, reformat the phone number.
  - Counts requests per second.
- **Tests:**
  - [ ] Two upserts with the same `Portal_Id__c` → one record.
  - [ ] An update changes only the fields sent.
  - [ ] Each fault mode behaves as configured.
  - [ ] The request counter is accurate.
- **Commit:** `fake-sf: upsert, partial update, changed-since, fault switches`

### 7. Token-bucket rate limiter · design §6, diagram
- **Goal:** every Salesforce call takes a token first. The bucket refills at 90/s, holds at most 10, and starts empty.
- **Tests (fake clock):**
  - [ ] **No 1-second window ever has more than 100 calls** under a sustained flood.
  - [ ] The bucket starts empty after a restart (no burst).
  - [ ] After a 429: pause for `Retry-After`, resume at 45/s, back up to 90.
  - [ ] **A lower cap (e.g. 5/s) is enforced exactly** (for the demo; the brief requires this).
- **Commit:** `limiter: token bucket 90/s burst 10, slow-down on 429`

### 8. Outbox worker · design §6
- **Goal:**
  - Wake on `LISTEN` and also poll every 1 s.
  - Claim jobs with `FOR UPDATE SKIP LOCKED`: live first, one job per record at a time, set `locked_until`.
  - Skip fields where current value = `sf_value`.
  - Write `sent_values` before the call, take a token, call fake Salesforce, handle the result.
- **Tests:**
  - [ ] 2xx → `done`, `sf_value` set, `sf_id` saved on create.
  - [ ] 429 → the job is kept (`pending`, `next_attempt_at` set), and it isn't counted as a failed attempt.
  - [ ] 5xx → backoff 1, 2, 4 … then success.
  - [ ] 4xx → `failed`. The edit is still in Postgres.
  - [ ] Two jobs for the same record are sent in order, never at the same time.
  - [ ] A field that Salesforce already holds isn't sent (no call, no token).
  - [ ] Worker crashes mid-call → reclaimed after `locked_until` → re-sent safely (upsert = no duplicate).
  - [ ] A missed `NOTIFY` is still picked up by the 1 s poll.
- **Commit:** `worker: outbox claim with SKIP LOCKED, skip fields Salesforce already holds`

### 9. Echo and loop prevention · design §9 · ⚠ decide D1 first
- **Goal:**
  - Recognise echoes; an echo updates only `sf_value`, never the current value.
  - Convergence check: if current value ≠ `sf_value`, queue a job.
- **Tests:**
  - [ ] **Finance sets Noida → we send it → echo Noida → `sf_value` = current → nothing is sent back** *(brief demo check 3)*.
  - [ ] An echo never changes the current value, even when its `occurredAt` is newer than the current value's.
  - [ ] Race: finance Noida (.000), sales Pune (.400), we send Noida (.600) → both sides end with **Pune**, in **both** webhook arrival orders.
  - [ ] *(If D1 = B)* Salesforce reformats our phone number → treated as a Salesforce edit → no loop.
  - [ ] *(If D1 = B)* The 4th repair send for a field within 10 min is blocked and raises an alert.
- **Commit:** `loop: echo updates sf_value only; send only when Salesforce differs`

### 10. Circuit breaker and restart durability · design §10
- **Goal:**
  - Open after 5 failures in a row; probe every 30 s.
  - Save `outage_started_at`.
  - Pending jobs survive a restart.
- **Tests:**
  - [ ] **Fake Salesforce down → portal edits queue → close the database and restart the app → jobs still `pending` → Salesforce back up → jobs sent** *(brief demo check 4)*.
  - [ ] While the breaker is open, only probes are sent (1 per 30 s, each taking a token).
  - [ ] A successful probe closes the breaker.
- **Commit:** `outage: circuit breaker, durable backlog across restart`

### 11. Reconciler · design §10 (+ D2.1, D2.2)
- **Goal:**
  - After recovery, fetch records changed since the outage began (minus 5 min), page by page, each page taking a token.
  - Merge them, treating a field as changed only if it differs from `sf_value`.
  - Advance the watermark. Also run every 15 min.
- **Tests:**
  - [ ] A webhook dropped by fake Salesforce is recovered.
  - [ ] **Outage scenario:** Salesforce has city Pune → finance sets Noida during the outage (queued) → sales changes only the phone → after recovery: **city = Noida** (and sent), **phone = the sales value**.
  - [ ] The watermark advances, so a second run fetches nothing new.
  - [ ] Every query page uses a token.
- **Commit:** `reconcile: changed-since pull, sf_value comparison, runs before drain`

### 12. Drain and priority · design §10
- **Goal:** recovery order is reconcile, then drain. Live jobs get tokens before backlog jobs.
- **Tests:**
  - [ ] A live edit during the drain is sent before the remaining backlog.
  - [ ] **The §10 arithmetic at a small scale:** cap 10/s, live 2/s, backlog 80 jobs → drain ≈ 80 ÷ (10 − 2) = **10 s** (fake clock, ±1 s).
- **Commit:** `drain: live-first priority; drain time matches budget minus live`

### 13. Monitoring numbers · design §11
- **Goal:** compute the three numbers and alert at the design's thresholds.
- **Tests:**
  - [ ] Oldest pending outbox job > 60 s for 5 min → alert; under that → no alert.
  - [ ] No webhook for > 5 min (business hours) → alert.
  - [ ] Salesforce error rate (429 + 5xx) > 5% for 5 min → alert.
- **Commit:** `monitoring: three numbers with design thresholds`

### 14. End-to-end scenario and demo · brief: "one command runs a demo"
- **Goal:**
  - The brief's scenario as one test: sales creates (Pune) → finance sets Noida → sales changes the phone (`evt_1001`) → duplicate → late `evt_0999`.
  - `npm run demo` runs the 4 brief checks with a visible low cap and prints each step.
- **Tests:**
  - [ ] Final values: city = Noida, phone = `+919876543210`.
  - [ ] History answers "who changed the city" and "who changed the phone", including the superseded edit.
  - [ ] `npm install && npm run demo` exits 0 only if all of its assertions pass.
- **Commit:** `demo: brief scenario and the four checks in one command`

---

## Brief's demo checks → subtasks

| Brief check | Subtask |
|---|---|
| Duplicate webhook | 4 |
| Older event after a newer one | 4 (logic in 2) |
| Webhook that must not be sent back to Salesforce | 9 |
| Pending call survives a restart while fake Salesforce is down | 10 |
| Code enforces the cap it's given | 7 |
