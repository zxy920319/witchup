-- +goose Up
ALTER TABLE collaboration_sessions ADD CONSTRAINT session_actor_binding
    UNIQUE (workspace_id,project_id,id,actor_id);

CREATE TABLE command_receipts (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    session_id uuid,
    operation text NOT NULL CHECK (btrim(operation) <> ''),
    request_key uuid NOT NULL,
    request_hash bytea NOT NULL CHECK (octet_length(request_hash)=32),
    status_code integer NOT NULL CHECK (status_code BETWEEN 200 AND 299),
    response bytea NOT NULL,
    etag text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE NULLS NOT DISTINCT (workspace_id,project_id,actor_id,session_id,operation,request_key),
    UNIQUE (workspace_id,project_id,id),
    FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id),
    FOREIGN KEY (workspace_id,actor_id) REFERENCES actors(workspace_id,id),
    FOREIGN KEY (workspace_id,project_id,session_id,actor_id)
        REFERENCES collaboration_sessions(workspace_id,project_id,id,actor_id)
);
CREATE TRIGGER immutable_command_receipt BEFORE UPDATE OR DELETE ON command_receipts
    FOR EACH ROW EXECUTE FUNCTION protect_revision();

-- One row is both the committed outbox message and the durable delivery job.
CREATE TABLE outbox_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    command_id uuid NOT NULL,
    topic text NOT NULL CHECK (btrim(topic) <> ''),
    delivery_key text NOT NULL CHECK (btrim(delivery_key) <> ''),
    payload json NOT NULL,
    provider_idempotent boolean NOT NULL,
    max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 100),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND max_attempts),
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    deadline timestamptz,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','delivered','dead','missed','unknown')),
    lease_token uuid,
    lease_until timestamptz,
    version bigint NOT NULL DEFAULT 1 CHECK (version>0),
    CHECK ((state='leased')=(lease_token IS NOT NULL)),
    CHECK ((state='leased')=(lease_until IS NOT NULL)),
    CHECK (state<>'pending' OR attempts<max_attempts),
    UNIQUE (workspace_id,project_id,topic,delivery_key),
    FOREIGN KEY (workspace_id,project_id,command_id) REFERENCES command_receipts(workspace_id,project_id,id)
);
CREATE INDEX pending_jobs ON outbox_jobs(workspace_id,project_id,available_at,id) WHERE state='pending';
CREATE INDEX expired_jobs ON outbox_jobs(workspace_id,project_id,lease_until,id) WHERE state='leased';

-- +goose Down
DROP TABLE outbox_jobs;
DROP TABLE command_receipts;
ALTER TABLE collaboration_sessions DROP CONSTRAINT session_actor_binding;
