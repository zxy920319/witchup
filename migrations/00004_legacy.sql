-- +goose Up
-- Import history is inert. Legacy sessions, credentials and provider effects
-- must never be treated as active grants, leases or outbound work.
CREATE TABLE legacy_imports (
    workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
    exported_at timestamptz NOT NULL,
    bundle_sha256 text NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
    manifest json NOT NULL
);

CREATE TABLE legacy_records (
    workspace_id uuid NOT NULL REFERENCES legacy_imports,
    collection text NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    source_id text,
    record json NOT NULL,
    sha256 text NOT NULL CHECK (sha256 = encode(sha256(convert_to(record::text,'UTF8')), 'hex')),
    PRIMARY KEY (workspace_id,collection,ordinal)
);
CREATE INDEX legacy_source ON legacy_records(workspace_id,collection,source_id);

CREATE TABLE legacy_ticket_links (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    ticket_id uuid NOT NULL,
    parent_ticket_id uuid NOT NULL,
    PRIMARY KEY (workspace_id,project_id,ticket_id),
    FOREIGN KEY (workspace_id,project_id,ticket_id) REFERENCES ticket_work,
    FOREIGN KEY (workspace_id,project_id,parent_ticket_id) REFERENCES ticket_work
);

CREATE TABLE legacy_attachments (
    workspace_id uuid NOT NULL REFERENCES legacy_imports,
    project_id uuid NOT NULL,
    id uuid NOT NULL,
    created_at timestamptz NOT NULL,
    media_type text NOT NULL,
    content bytea NOT NULL,
    byte_length bigint NOT NULL CHECK (byte_length=octet_length(content)),
    sha256 text NOT NULL CHECK (sha256=encode(sha256(content),'hex')),
    PRIMARY KEY (workspace_id,id),
    FOREIGN KEY (workspace_id,project_id) REFERENCES projects(workspace_id,id)
);
CREATE TRIGGER immutable_legacy_import BEFORE UPDATE OR DELETE ON legacy_imports
    FOR EACH ROW EXECUTE FUNCTION protect_revision();
CREATE TRIGGER immutable_legacy_record BEFORE UPDATE OR DELETE ON legacy_records
    FOR EACH ROW EXECUTE FUNCTION protect_revision();
CREATE TRIGGER immutable_legacy_attachment BEFORE UPDATE OR DELETE ON legacy_attachments
    FOR EACH ROW EXECUTE FUNCTION protect_revision();
CREATE TRIGGER immutable_legacy_link BEFORE UPDATE OR DELETE ON legacy_ticket_links
    FOR EACH ROW EXECUTE FUNCTION protect_revision();

-- +goose Down
DROP TABLE legacy_attachments,legacy_ticket_links,legacy_records,legacy_imports;
