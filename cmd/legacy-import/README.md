# Offline SQLite trial import (WU-020, MIG-03)

Run from a trusted checkout with the locked Node dependencies installed (Node 24 or 26), Go and a consistent **offline backup** of the matching SQLite schema. Keep the backup private. Never pass the running service's database or redirect its output to logs. Use a binary-safe pipe such as PowerShell 7.4+ or Bash.

```sh
node cmd/legacy-import/export.mjs /private/backup.sqlite | go run ./cmd/legacy-import
```

This validates only. To import, provision a disposable empty PostgreSQL database with the embedded Goose migrations through 00004. Supply WITCHUP_TRIAL_POSTGRES through protected local configuration. Append `--apply` to the Go command. No connection is opened during validation. Inspect legacy_imports for the canonical bundle hash, timestamp and collection counts after a successful run or uncertain commit. Never retry into a populated target. An error before commit rolls back the transaction. To discard a committed trial, discard its entire isolated database. Goose Down alone would leave projected Core rows.

The exporter checks migration checksums, reads the typed logical snapshot with query_only, checks foreign keys and selected source counts, and reports up to 100 orphan locations per check on stderr. Repair the input backup separately. Never silently drop a missing parent. Published schema, graph, manifest and decoded image checks run before database writes. Limits inherited from logical recovery are 100,000 objects and 10 MiB minus 1 KiB including base64. Oversized exports fail. WU-022 must assess actual size and reconcile full-scale data before cutover.

## Mapping

- Every typed collection retains the original JSON in legacy_records, keyed by workspace, collection and zero-based ordinal. The source_id index holds original IDs where present, project IDs for instructions and attachment IDs for blobs. Composite keys and records without IDs retain their fields in the record. Hashes cover canonical bytes. Historical events, references, decisions, execution evidence, sessions and effects remain inert. The source is the logical export inventory in apps/api/src/local/export-inventory.ts. Machine-local credentials, DPAPI stores and live access are outside the export.
- The first exported workspace is the local identity. Project IDs, times, versions and keys map to projects. The owner ID maps to an owner actor without credentials. Agents start disabled. Unmapped historical revision authors keep their IDs as disabled non-owner actors (the agent role). Their original kind remains in the archived principal record. No grants, leases, replay receipts, live sessions or sends are created.
- Tickets keep IDs, row versions and assignment epochs in ticket_work. Parent relationships use same-project foreign keys in legacy_ticket_links. Active execution claims are detached and projected as blocked. Original status, task versions and assignment history remain in the archive.
- Documents retain drafts and publication pointers. Null drafts project as empty strings and remain null in legacy_records. Instruction document IDs use project IDs. Revision bodies, hashes, timestamps and authors are copied. The legacy revision lacks a title so the projected title is empty. Unrepresentable data or constraints abort the trial.
- Attachment bytes and metadata use legacy_attachments with hash and length checks. The original metadata lacks the uploader and filename required by the live attachments table. Keep the original instead of inventing either.

Set WITCHUP_TEST_EXPORT=1 and WITCHUP_TEST_POSTGRES to a disposable database for `go test -count=1 -run TestImport ./cmd/legacy-import`. This builds a synthetic backup with the legacy API, checks byte preservation, orphan and corruption rejection, imports into an isolated schema and compares records and relational projections. The optional WITCHUP_TEST_BUNDLE test path exercises only the database half with a previously validated fixture.

## Historical v33 records

The offline exporter and migration bridge can derive a missing owner claim session only when exactly one execution in the same assignment epoch corroborates the ticket, project, time, agent and session. The original hierarchy event stays unchanged. Explicit unknown IDs, contradictory bindings or ambiguous runs stop migration. Inspect the source history before retrying. Never insert an invented session.

The migration bridge accepts typed board ordering fields on tickets.reordered, repair metadata on maintenance.stale_execution_pointer_repaired, and historical scopes on codex.permissions_updated. These records remain inert. The backup filename is private provenance and must never be opened, logged or interpreted as a server path. Desktop logical recovery keeps its existing schema and explicit-session requirement.
