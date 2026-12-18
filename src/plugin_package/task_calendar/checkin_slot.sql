CREATE SCHEMA IF NOT EXISTS aigx_plugin_checkin;

CREATE TABLE IF NOT EXISTS aigx_plugin_checkin.schedules (
    tenant text COLLATE "C" NOT NULL,
    account text COLLATE "C" NOT NULL,
    task text COLLATE "C" NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    account_generation bigint NOT NULL CHECK (account_generation > 0),
    pin bytea NOT NULL CHECK (octet_length(pin) = 32),
    due bigint NOT NULL CHECK (due >= 946684800000 AND due < 4102444800000 AND due % 60000 = 0),
    enabled boolean NOT NULL,
    PRIMARY KEY (tenant, account, task)
);

CREATE TABLE IF NOT EXISTS aigx_plugin_checkin.slots (
    tenant text COLLATE "C" NOT NULL,
    account text COLLATE "C" NOT NULL,
    task text COLLATE "C" NOT NULL,
    due bigint NOT NULL,
    revision bigint NOT NULL,
    account_generation bigint NOT NULL,
    pin bytea NOT NULL,
    owner text NOT NULL,
    outcome text NOT NULL DEFAULT 'indeterminate'
        CHECK (outcome IN ('indeterminate', 'confirmed', 'rejected')),
    PRIMARY KEY (tenant, account, task, due)
);

-- The nullable column preserves existing history; only new starts can be completed.
ALTER TABLE aigx_plugin_checkin.slots
    ADD COLUMN IF NOT EXISTS started_at timestamptz;

-- Schedule changes are authoritative in this database. Revisions fence changes
-- to time, package and permission. An account generation cannot be rolled back.
CREATE OR REPLACE FUNCTION aigx_plugin_checkin.set_schedule(
    t text, a text, k text, r bigint, g bigint, p bytea, d bigint, e boolean
) RETURNS boolean LANGUAGE plpgsql STRICT SET search_path = pg_catalog AS $$
BEGIN
    INSERT INTO aigx_plugin_checkin.schedules AS stored
        (tenant, account, task, revision, account_generation, pin, due, enabled)
        VALUES (t, a, k, r, g, p, d, e)
        ON CONFLICT (tenant, account, task) DO UPDATE SET
            revision = excluded.revision, account_generation = excluded.account_generation,
            pin = excluded.pin, due = excluded.due, enabled = excluded.enabled
        WHERE stored.revision < excluded.revision
          AND stored.account_generation <= excluded.account_generation;
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION aigx_plugin_checkin.claim_slot(
    t text, a text, k text, r bigint, g bigint, p bytea, d bigint, o text
) RETURNS text LANGUAGE plpgsql STRICT SET search_path = pg_catalog AS $$
DECLARE
    s aigx_plugin_checkin.schedules%ROWTYPE;
    now_ms bigint;
BEGIN
    SELECT * INTO s FROM aigx_plugin_checkin.schedules
        WHERE tenant = t AND account = a AND task = k FOR UPDATE;
    IF NOT FOUND OR NOT s.enabled OR s.revision <> r OR s.account_generation <> g
        OR s.pin <> p OR s.due <> d
    THEN RETURN 'ineligible'; END IF;

    -- The database clock chooses the current UTC minute after acquiring the lock.
    now_ms := floor(extract(epoch FROM clock_timestamp()))::bigint * 1000;
    IF now_ms < s.due OR now_ms >= s.due + 60000
    THEN RETURN 'ineligible'; END IF;

    INSERT INTO aigx_plugin_checkin.slots
        (tenant, account, task, due, revision, account_generation, pin, owner)
        VALUES (t, a, k, d, r, g, p, o)
        ON CONFLICT (tenant, account, task, due) DO NOTHING;
    IF FOUND THEN RETURN 'admitted'; END IF;
    RETURN 'already_claimed';
END;
$$;

CREATE OR REPLACE FUNCTION aigx_plugin_checkin.authorize_start(
    t text, a text, k text, r bigint, g bigint, p bytea, d bigint, o text
) RETURNS boolean LANGUAGE plpgsql STRICT SET search_path = pg_catalog AS $$
DECLARE
    s aigx_plugin_checkin.schedules%ROWTYPE;
    now_ms bigint;
BEGIN
    SELECT * INTO s FROM aigx_plugin_checkin.schedules
        WHERE tenant = t AND account = a AND task = k FOR UPDATE;
    IF NOT FOUND OR NOT s.enabled OR s.revision <> r OR s.account_generation <> g
        OR s.pin <> p OR s.due <> d
    THEN RETURN false; END IF;

    -- The database clock chooses the current UTC minute after acquiring the lock.
    now_ms := floor(extract(epoch FROM clock_timestamp()))::bigint * 1000;
    IF now_ms < s.due OR now_ms >= s.due + 60000
    THEN RETURN false; END IF;

    UPDATE aigx_plugin_checkin.slots SET started_at = clock_timestamp()
        WHERE tenant = t AND account = a AND task = k AND due = d
          AND revision = r AND account_generation = g AND pin = p AND owner = o
          AND started_at IS NULL AND outcome = 'indeterminate';
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION aigx_plugin_checkin.complete_slot(
    t text, a text, k text, r bigint, g bigint, p bytea, d bigint, o text, result text
) RETURNS boolean LANGUAGE plpgsql STRICT SET search_path = pg_catalog AS $$
DECLARE
    s aigx_plugin_checkin.schedules%ROWTYPE;
BEGIN
    IF result NOT IN ('confirmed', 'rejected') THEN RETURN false; END IF;
    SELECT * INTO s FROM aigx_plugin_checkin.schedules
        WHERE tenant = t AND account = a AND task = k FOR UPDATE;
    -- The current generation may advance its schedule after the slot was dispatched.
    -- Only its current revision may accept a write-back.
    IF NOT FOUND OR NOT s.enabled OR s.revision <> r OR s.account_generation <> g
        OR s.pin <> p OR s.due <> d
    THEN RETURN false; END IF;

    UPDATE aigx_plugin_checkin.slots SET outcome = result
        WHERE tenant = t AND account = a AND task = k AND due = d
          AND revision = r AND account_generation = g AND pin = p AND owner = o
          AND started_at IS NOT NULL AND outcome = 'indeterminate';
    RETURN FOUND;
END;
$$;
