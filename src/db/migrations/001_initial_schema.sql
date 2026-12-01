-- Design v2 §4: the tables we store.
-- Tables are created in dependency order: records, events, history, state, outbox, sync_state.

-- Field names allowed per object type (brief: "about these fields, and no others").
-- Used by field_history, field_state and outbox so a typo can never be stored.
CREATE FUNCTION is_known_field(p_object_type text, p_field text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_object_type
    WHEN 'customer' THEN p_field IN ('name', 'status', 'owner')
    WHEN 'contact'  THEN p_field IN ('full_name', 'phone', 'email', 'city', 'owner', 'customer_id')
    ELSE false
  END
$$;

CREATE FUNCTION are_known_fields(p_object_type text, p_fields text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT bool_and(is_known_field(p_object_type, f)) FROM unnest(p_fields) AS f
$$;

-- ---------------------------------------------------------------------------
-- Current values the portal shows. `id` is ours; `sf_id` stays empty until
-- Salesforce confirms a portal-created record.
-- ---------------------------------------------------------------------------
CREATE TABLE customers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sf_id           text UNIQUE,
  name            text,
  status          text,
  owner           text,
  -- A contact named a customer we had not seen yet (plan D2.3). Its fields
  -- fill in when the customer's own webhook arrives.
  is_placeholder  boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by      text NOT NULL,
  created_source  text NOT NULL CHECK (created_source IN ('salesforce', 'portal'))
);

CREATE TABLE contacts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sf_id           text UNIQUE,
  -- Our customer id (not Salesforce's), so it works before Salesforce assigns one.
  customer_id     uuid REFERENCES customers (id),
  full_name       text,
  phone           text,
  email           text,
  city            text,
  owner           text,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by      text NOT NULL,
  created_source  text NOT NULL CHECK (created_source IN ('salesforce', 'portal'))
);
CREATE INDEX contacts_by_customer ON contacts (customer_id);

-- ---------------------------------------------------------------------------
-- Every webhook we accepted. The primary key on event_id is the duplicate rule (§8).
-- ---------------------------------------------------------------------------
CREATE TABLE inbound_events (
  event_id        text PRIMARY KEY,
  object_type     text NOT NULL CHECK (object_type IN ('customer', 'contact')),
  sf_record_id    text NOT NULL,
  occurred_at     timestamptz NOT NULL,
  changed_by      text NOT NULL,
  payload         jsonb NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  result          text
);

-- ---------------------------------------------------------------------------
-- Every edit ever made. Append-only: rows are never updated or deleted (§4).
-- record_id is not a foreign key because one table serves both object types.
-- ---------------------------------------------------------------------------
CREATE TABLE field_history (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  object_type     text NOT NULL,
  record_id       uuid NOT NULL,
  field           text NOT NULL,
  value           text,
  changed_at      timestamptz NOT NULL,          -- occurredAt, or Postgres clock for portal saves
  received_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  source          text NOT NULL CHECK (source IN ('salesforce', 'portal')),
  changed_by      text NOT NULL,
  event_id        text REFERENCES inbound_events (event_id),
  outcome         text NOT NULL CHECK (outcome IN ('applied', 'superseded', 'echo', 'duplicate')),
  CHECK (is_known_field(object_type, field))
);
CREATE INDEX field_history_by_field ON field_history (object_type, record_id, field, changed_at);

CREATE FUNCTION forbid_history_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'field_history is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER field_history_no_update_delete
  BEFORE UPDATE OR DELETE ON field_history
  FOR EACH ROW EXECUTE FUNCTION forbid_history_change();

CREATE TRIGGER field_history_no_truncate
  BEFORE TRUNCATE ON field_history
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_history_change();

-- ---------------------------------------------------------------------------
-- One row per field: the ordering key of the current winner (§7) and
-- sf_value, what we believe Salesforce holds (§9).
-- ---------------------------------------------------------------------------
CREATE TABLE field_state (
  object_type     text NOT NULL,
  record_id       uuid NOT NULL,
  field           text NOT NULL,
  -- Ordering key of the current value: (changed_at, source rank, tiebreak).
  changed_at      timestamptz NOT NULL,
  source          text NOT NULL CHECK (source IN ('salesforce', 'portal')),
  changed_by      text NOT NULL,
  tiebreak        text NOT NULL,                 -- eventId for Salesforce, history id for portal
  history_id      bigint NOT NULL REFERENCES field_history (id),
  -- What we believe Salesforce currently holds for this field.
  sf_value        text,
  sf_value_at     timestamptz,
  PRIMARY KEY (object_type, record_id, field),
  CHECK (is_known_field(object_type, field))
);

-- ---------------------------------------------------------------------------
-- Salesforce calls we still owe. Our durable queue (§2, §6, §10).
-- ---------------------------------------------------------------------------
CREATE TABLE outbox (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  object_type     text NOT NULL CHECK (object_type IN ('customer', 'contact')),
  record_id       uuid NOT NULL,
  operation       text NOT NULL CHECK (operation IN ('create', 'update')),
  -- Field NAMES only: the worker sends the current value at send time.
  fields          text[] NOT NULL CHECK (cardinality(fields) > 0),
  sent_values     jsonb,                         -- written BEFORE the call (echo can beat the reply)
  sent_at         timestamptz,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'in_flight', 'done', 'failed')),
  priority        smallint NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),  -- 0 = live, 1 = backlog
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  locked_until    timestamptz,                   -- lease: reclaim if the worker dies mid-call
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at    timestamptz,
  CHECK (are_known_fields(object_type, fields))
);
-- Worker claim order: pending first, live before backlog, oldest due first.
CREATE INDEX outbox_claim ON outbox (status, priority, next_attempt_at);
-- At most one pending job per record: new edits are merged into it.
CREATE UNIQUE INDEX outbox_one_pending_per_record
  ON outbox (object_type, record_id) WHERE status = 'pending';
-- At most one call in progress per record: keeps per-record order.
CREATE UNIQUE INDEX outbox_one_in_flight_per_record
  ON outbox (object_type, record_id) WHERE status = 'in_flight';

-- ---------------------------------------------------------------------------
-- Small facts that must survive a restart: reconcile_watermark,
-- last_webhook_at, outage_started_at.
-- ---------------------------------------------------------------------------
CREATE TABLE sync_state (
  key             text PRIMARY KEY,
  value           text,
  updated_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
