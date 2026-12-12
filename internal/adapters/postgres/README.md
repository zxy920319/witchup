# PostgreSQL storage tests

WU-017 and WU-018 provide isolated PostgreSQL repositories. The preview binary still uses memory. Nothing runs migrations on application startup.

## Reproduce

Use PostgreSQL 17.12 with UTF-8 and a disposable test database. Set `WITCHUP_TEST_POSTGRES` in the test process environment to a connection URL for an account allowed to create schemas. Never point it at an installed instance or production data. Run `go test -count=1 -v ./internal/adapters/postgres`. Without that variable the integration test skips. The Go Core PostgreSQL job supplies a temporary service for pull requests.

The test sets a unique search path per pool, applies embedded Goose migrations, checks revision and isolation rules, rolls back the migration, reapplies it and drops only the test schema. Down removes all tables introduced by that migration. Use it only on disposable data.

Regenerate the checked-in pgx/v5 queries with `sqlc generate` from the repository root using sqlc 1.29.0. Edit queries.sql, work.sql and the migration sources, then regenerate. Go module versions are pinned in go.mod.

## Boundaries

- Workspace and actor IDs scope project access. Composite foreign keys reject grants and publication authors from other workspaces. Callers must still authorize the operation and validate domain inputs before persistence.
- Versioned mutations return pgx.ErrNoRows for stale, missing or ineligible rows. Resolve visibility before translating this to an HTTP error. The queries accept a pool or transaction.
- Publishing normalizes line endings, snapshots draft content, hashes UTF-8 bytes and advances the current pointer in one SQL statement. Draft edits leave the current revision intact. Published history and context snapshots reject row edits and deletion.
- StoreSnapshot accepts canonical bytes produced by the context ledger. A duplicate digest for the same project and ticket keeps its original ID. Read it with FindSnapshot. The database checks the embedded ticket ID and hash. Resolving the ticket within the project remains the caller's responsibility until the ticket store is integrated.
- This slice excludes credential issuance, the transactional outbox, import and production cutover. No legacy credentials or data are copied.

## Execution storage

Migration 00002 adds the ticket ownership and state fields used for execution. The caller supplies authorized identities, project and ticket IDs, validated snapshots, and results that have already met the domain acceptance and merge gates. This adapter does not expose an HTTP endpoint. It stores attachment metadata only. Keep blob content, credentials and private drafts out of these queries.

- ClaimTicket compares the row version and requires an unclaimed ticket and active session. It changes ownership only. StartExecution checks the primary session and binds the snapshot to the same ticket and project. Additional collaborator registration remains in the domain layer.
- EndSession takes a session lock in a transaction before stopping active runs and releasing unfinished work. A new claim needs the updated ticket version. SubmitResult first locks the live session and actor, then commits execution completion, ticket completion and the result in the same transaction. Both paths lock the session before the ticket. Ticket rows reject direct deletion even before the first execution. It does not update parents.
- Receipts belong to executions so integration evidence can precede a result. Retrospectives store each report revision including source references. Payloads use JSON to preserve escaped characters. Session and execution bindings cannot be rewritten. Results, receipts, reports, attachment metadata and audit events reject updates and deletes.
- AuditAfter reads committed events by project position. Advance the cursor to the last row returned. Project-local counter updates serialize allocation through commit and roll back with failed writes. Audit records contain identifiers and actions, excluding report contents. External delivery is separate work in WU-019.

The integration test races two physical connections, releases and reclaims work, forces foreign key and audit failures, and compares twelve concurrent receipts with their audit entries. Goose DownTo(0) removes the test tables before a fresh Up. Dropping migration 00002 destroys its stored execution history. Use disposable schemas only.

## Transactional outbox and jobs

Migration 00003 stores the replay receipt and each queued message in the same PostgreSQL transaction as the command. No scheduler is started. The preview still uses memory.

1. Authenticate and authorize every call, including retries. Give `ExecuteOnce` a trusted workspace, project, actor, optional session, operation (method and concrete path), UUID key and validated JSON. Use the shared canonical JSON format with safe integer values. A matching retry returns the saved status, body and ETag with the replay flag. Duplicate object keys and unpaired Unicode surrogates return `ErrInvalidCommand` before any database access. A different valid payload for the same key returns `ErrKeyReused`.
2. Run database writes only through the supplied transaction-bound queries. Return a successful reply and zero or more messages. Each delivery key must be stable and unique within its project and topic. For reminders, include the occurrence, rule and channel. A duplicate delivery key on a separate command rejects that transaction. Never store credentials in responses or jobs.
3. Poll `Lease` for one project at a time. Each call recovers up to 100 expired leases or missed deadlines, then tries one due row using SKIP LOCKED. A worker can see pgx.ErrNoRows while other rows are locked or more recovery remains. Keep polling. Lease durations and retry delays use millisecond precision. Choose a lease longer than the provider timeout.
4. Perform external calls only after the lease commits. Send the same provider key on every attempt and scope it to the originating project and topic. Set ProviderIdempotent only when the provider guarantees deduplication throughout the retry window. Finish with the returned job, including its original version and token. ErrLostLease means the worker can no longer update this job.
5. Use RetryableFailure only for confirmed non-delivery. Unknown outcomes and expired leases without provider deduplication enter `unknown` for reconciliation. Safe retries are bounded by MaxAttempts and the optional deadline. Exhausted known failures become `dead`, overdue pending jobs become `missed`. Delivery never completes the originating ticket.

The integration suite tests rollback on duplicate enqueue, concurrent command replay, canonical payload mismatch, session isolation, a fresh pool, concurrent workers, expired and stale leases, retry delays, deadlines and uncertain delivery. Down discards jobs and receipts. Use only disposable schemas for migration rollback tests.
