-- Project only facts the live schema can represent without fabricating data.
-- All original rows remain in legacy_records, including historical principals.
INSERT INTO actors (workspace_id,id,role)
SELECT w.workspace_id,(r.record->>'owner_principal_id')::uuid,'owner'
FROM legacy_imports w JOIN legacy_records r USING (workspace_id)
WHERE r.collection='workspaces' AND r.source_id=w.workspace_id::text;

INSERT INTO actors (workspace_id,id,role,disabled,row_version)
SELECT workspace_id,(record->>'id')::uuid,'agent',true,(record->>'row_version')::bigint
FROM legacy_records WHERE collection='agents';

-- Historical owners retain attribution only. The live schema has a single
-- owner slot. Use disabled non-owner actors for otherwise unmapped authors.
INSERT INTO actors (workspace_id,id,role,disabled)
SELECT p.workspace_id,p.source_id::uuid,'agent',true
FROM legacy_records p
WHERE p.collection='principals'
  AND EXISTS (SELECT FROM legacy_records r WHERE r.workspace_id=p.workspace_id
      AND r.collection IN ('instruction_revisions','spec_revisions')
      AND r.record->>'actor_id'=p.source_id)
  AND NOT EXISTS (SELECT FROM actors a WHERE a.workspace_id=p.workspace_id AND a.id=p.source_id::uuid);

INSERT INTO projects (workspace_id,id,project_key,name,description,default_ticket_type,archived,row_version,created_at)
SELECT workspace_id,(record->>'id')::uuid,record->>'key',record->>'name',record->>'description',
       record->>'default_ticket_type',(record->>'archived')::boolean,(record->>'row_version')::bigint,
       (record->>'created_at')::timestamptz
FROM legacy_records WHERE collection='projects';

-- Keep the source card in legacy_records. Project started work onto
-- visible ancestors without manufacturing an owner decision or closure.
WITH RECURSIVE cards AS (
 SELECT workspace_id, (record->>'project_id')::uuid project_id,
        (record->>'id')::uuid id, (record->>'parent_ticket_id')::uuid parent_id,
        record->>'state' state, record->>'active_execution_id' active,
        (record->>'row_version')::bigint version,
        (record->>'assignment_epoch')::bigint epoch,
        NOT (record->>'archived')::boolean AND record->>'state'<>'cancelled' effective
 FROM legacy_records WHERE collection='tickets'
), started(workspace_id,project_id,id) AS (
 SELECT workspace_id,project_id,parent_id FROM cards
 WHERE effective AND parent_id IS NOT NULL AND (state IN ('done','in_progress') OR active IS NOT NULL)
 UNION
 SELECT p.workspace_id,p.project_id,p.parent_id FROM started s
 JOIN cards p USING(workspace_id,project_id,id)
 WHERE p.effective AND p.parent_id IS NOT NULL
)
INSERT INTO ticket_work (workspace_id,project_id,id,row_version,assignment_epoch,state)
SELECT workspace_id,project_id,id,version,epoch,
       CASE WHEN active IS NOT NULL THEN 'blocked'
            WHEN effective AND state IN ('todo','backlog') AND s.id IS NOT NULL THEN 'in_progress'
            ELSE state END
FROM cards LEFT JOIN started s USING(workspace_id,project_id,id);

INSERT INTO legacy_ticket_links
SELECT workspace_id,(record->>'project_id')::uuid,(record->>'id')::uuid,(record->>'parent_ticket_id')::uuid
FROM legacy_records WHERE collection='tickets' AND record->>'parent_ticket_id' IS NOT NULL;

INSERT INTO documents (workspace_id,project_id,id,kind,title,body,row_version,published,archived)
SELECT workspace_id,(record->>'project_id')::uuid,(record->>'id')::uuid,'spec',
       record->>'title',coalesce(record->>'draft_body',''),(record->>'row_version')::bigint,
       (record->>'published_revision')::bigint,(record->>'archived')::boolean
FROM legacy_records WHERE collection='specs'
UNION ALL
SELECT workspace_id,(record->>'project_id')::uuid,(record->>'project_id')::uuid,'instruction',
       '',coalesce(record->>'draft_body',''),(record->>'row_version')::bigint,(record->'published'->>'revision')::bigint,false
FROM legacy_records WHERE collection='instructions';

-- Legacy revision rows have no historical title. Keep them in the immutable
-- archive and use an empty title in the projection when the original is absent.
INSERT INTO document_revisions (workspace_id,project_id,document_id,revision,title,body,body_sha256,actor_id,change_note,published_at)
SELECT d.workspace_id,d.project_id,d.id,(r.record->>'revision')::bigint,
       coalesce(r.record->>'title',''),r.record->>'body',r.record->>'sha256',
       (r.record->>'actor_id')::uuid,r.record->>'change_note',(r.record->>'published_at')::timestamptz
FROM legacy_records r JOIN documents d ON r.workspace_id=d.workspace_id
    AND d.id=(r.record->>'document_id')::uuid AND d.kind=r.record->>'document_kind'
WHERE r.collection IN ('instruction_revisions','spec_revisions');

INSERT INTO legacy_attachments (workspace_id,project_id,id,created_at,media_type,content,byte_length,sha256)
SELECT a.workspace_id,(a.record->>'project_id')::uuid,a.source_id::uuid,
       (a.record->>'created_at')::timestamptz,a.record->>'media_type',
       decode(b.record->>'content_base64','base64'),(a.record->>'byte_length')::bigint,a.record->>'sha256'
FROM legacy_records a JOIN legacy_records b USING (workspace_id,source_id)
WHERE a.collection='attachments' AND b.collection='attachment_blobs';
