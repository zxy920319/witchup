-- name: lockRequest :exec
-- Collisions only serialize callers. Replay uses the entire scope below.
SELECT pg_advisory_xact_lock(sqlc.arg(lock_key)::bigint);

-- name: findCommand :one
SELECT * FROM command_receipts
WHERE workspace_id=$1 AND project_id=$2 AND actor_id=$3
  AND session_id IS NOT DISTINCT FROM sqlc.narg(session_id)::uuid
  AND operation=$4 AND request_key=$5;

-- name: saveCommand :exec
INSERT INTO command_receipts(id,workspace_id,project_id,actor_id,session_id,operation,request_key,request_hash,status_code,response,etag)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11);

-- name: enqueue :exec
INSERT INTO outbox_jobs(workspace_id,project_id,command_id,topic,delivery_key,payload,provider_idempotent,max_attempts,available_at,deadline)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,coalesce(sqlc.narg(due)::timestamptz,clock_timestamp()),$9);

-- name: GetJob :one
SELECT * FROM outbox_jobs WHERE workspace_id=$1 AND project_id=$2 AND topic=$3 AND delivery_key=$4;

-- name: RecoverJobs :execrows
-- A crashed sender may have reached the provider. Never repeat an unsafe send.
WITH due AS (
    SELECT j.id FROM outbox_jobs j WHERE j.workspace_id=$1 AND j.project_id=$2
      AND ((j.state='leased' AND j.lease_until<=statement_timestamp())
        OR (j.state='pending' AND j.deadline<=statement_timestamp()))
    ORDER BY j.id LIMIT 100 FOR UPDATE SKIP LOCKED
)
UPDATE outbox_jobs j SET
    state=CASE WHEN j.state='leased' AND (NOT j.provider_idempotent
                     OR j.attempts>=j.max_attempts OR j.deadline<=statement_timestamp()) THEN 'unknown'
               WHEN j.deadline<=statement_timestamp() THEN 'missed'
               ELSE 'pending' END,
    lease_token=NULL,lease_until=NULL,version=j.version+1
FROM due WHERE j.id=due.id;

-- name: leaseJob :one
WITH candidate AS (
    SELECT j.id FROM outbox_jobs j
    WHERE j.workspace_id=$1 AND j.project_id=$2 AND j.state='pending'
      AND j.available_at<=statement_timestamp()
      AND (j.deadline IS NULL OR j.deadline>statement_timestamp())
    ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE outbox_jobs j SET state='leased',attempts=j.attempts+1,version=j.version+1,
    lease_token=gen_random_uuid(),
    lease_until=clock_timestamp()+sqlc.arg(lease_ms)::bigint * interval '1 millisecond'
FROM candidate WHERE j.id=candidate.id RETURNING j.*;

-- name: finishJob :one
-- Check expiry after acquiring the row lock, even if a writer was blocking us.
WITH locked AS MATERIALIZED (
    SELECT j.id,j.lease_until FROM outbox_jobs j
    WHERE j.id=$1 AND j.workspace_id=$2 AND j.project_id=$3 AND j.state='leased'
      AND j.lease_token=$4 AND j.version=$5 FOR UPDATE
)
UPDATE outbox_jobs AS job SET
    state=CASE WHEN sqlc.arg(outcome)::text='delivered' THEN 'delivered'
               WHEN sqlc.arg(outcome)::text='unknown' AND (NOT provider_idempotent
                    OR attempts>=max_attempts OR deadline<=clock_timestamp()) THEN 'unknown'
               WHEN sqlc.arg(outcome)::text='permanent' OR attempts>=max_attempts THEN 'dead'
               WHEN deadline<=clock_timestamp() THEN 'missed'
               ELSE 'pending' END,
    available_at=clock_timestamp()+sqlc.arg(delay_ms)::bigint * interval '1 millisecond',
    lease_token=NULL,lease_until=NULL,version=version+1
FROM locked WHERE job.id=locked.id AND locked.lease_until>clock_timestamp()
RETURNING job.*;
