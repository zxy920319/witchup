# Offline SQLite trial import (WU-020, MIG-03)

Run from a trusted checkout with the locked Node dependencies installed (Node 24 or 26), Go and a consistent **offline backup** of the matching SQLite schema. Keep the backup private. Never pass the running service's database or redirect its output to logs. Use a binary-safe pipe such as PowerShell 7.4+ or Bash.

```sh
node cmd/legacy-import/export.mjs /private/backup.sqlite | go run ./cmd/legacy-import
```

This validates only. To import, provision a disposable empty PostgreSQL database with the embedded Goose migrations through 00004. Supply WITCHUP_TRIAL_POSTGRES through protected local configuration. Append `--apply` to the Go command. No connection is opened during validation. Inspect legacy_imports for the canonical bundle hash, timestamp and collection counts after a successful run or uncertain commit. Never retry into a populated target. An error before commit rolls back the transaction. To discard a committed trial, discard its entire isolated database. Goose Down alone would leave projected Core rows.

The exporter checks migration checksums, reads the typed logical snapshot with query_only, checks foreign keys and selected source counts, and reports up to 100 orphan locations per check on stderr. Repair the input backup separately. Never silently drop a missing parent. Published schema, graph, manifest and decoded image checks run before database writes. Offline migration accepts up to 100,000 objects and 64 MiB including base64. Online logical recovery retains its 10 MiB request limit. Oversized exports fail. WU-022 must assess actual size and reconcile full-scale data before cutover.

## Mapping

- Every typed collection retains the original JSON in legacy_records, keyed by workspace, collection and zero-based ordinal. The source_id index holds original IDs where present, project IDs for instructions and attachment IDs for blobs. Composite keys and records without IDs retain their fields in the record. Hashes cover canonical bytes. Historical events, references, decisions, execution evidence, sessions and effects remain inert. The source is the logical export inventory in apps/api/src/local/export-inventory.ts. Machine-local credentials, DPAPI stores and live access are outside the export.
- The first exported workspace is the local identity. Project IDs, times, versions and keys map to projects. The owner ID maps to an owner actor without credentials. Agents start disabled. Unmapped historical revision authors keep their IDs as disabled non-owner actors (the agent role). Their original kind remains in the archived principal record. No grants, leases, replay receipts, live sessions or sends are created.
- Tickets keep IDs, row versions and assignment epochs in ticket_work. Parent relationships use same-project foreign keys in legacy_ticket_links. Active execution claims are detached and projected as blocked. A visible todo or backlog ancestor of completed or running work projects to in_progress. This does not grant acceptance. Original status, task versions and assignment history remain in the archive.
- Documents retain drafts and publication pointers. Null drafts project as empty strings and remain null in legacy_records. Instruction document IDs use project IDs. Revision bodies, hashes, timestamps and authors are copied. The legacy revision lacks a title so the projected title is empty. Unrepresentable data or constraints abort the trial.
- Attachment bytes and metadata use legacy_attachments with hash and length checks. The original metadata lacks the uploader and filename required by the live attachments table. Keep the original instead of inventing either.

Set WITCHUP_TEST_EXPORT=1 and WITCHUP_TEST_POSTGRES to a disposable database for `go test -count=1 -run TestImport ./cmd/legacy-import`. This builds a synthetic backup with the legacy API, checks byte preservation, orphan and corruption rejection, imports into an isolated schema and compares records and relational projections. The optional WITCHUP_TEST_BUNDLE test path exercises only the database half with a previously validated fixture.

## Historical v33 records

The offline exporter and migration bridge can derive a missing owner claim session only when exactly one execution in the same assignment epoch corroborates the ticket, project, time, agent and session. The original hierarchy event stays unchanged. Explicit unknown IDs, contradictory bindings or ambiguous runs stop migration. Inspect the source history before retrying. Never insert an invented session.

The migration bridge accepts typed board ordering fields on tickets.reordered, repair metadata on maintenance.stale_execution_pointer_repaired, and historical scopes on codex.permissions_updated. These records remain inert. The backup filename is private provenance and must never be opened, logged or interpreted as a server path. Desktop logical recovery keeps its existing schema and explicit-session requirement.

## Project trial and parent acceptance

For a single project, use `node cmd/legacy-import/export.mjs /private/backup.sqlite --project PROJECT_UUID` in the same pipeline. Unknown project IDs fail closed. The selected project includes shared identities and supporting history, so protect the output like a backup. A successful scoped run says nothing about unrelated projects. The source must pass the database foreign key check. Use a fresh target for each repeat.

The archive preserves the original state, parent evidence, completion gates and local branch references. The working projection places started parents in progress. Acceptance is a separate owner action. Current results and dependency identities must still match. For completed general work, an advance of existing publications or the first repository binding can be reviewed without redoing the task. Changing the specification set, task definition, dependency result or existing target invalidates this comparison. Execution freshness stays strict. A policy-only change from merged to work_completed removes only the parent merge requirement. Child merge requirements and revocations still apply. Only the owner can lower a merge gate. An owner can select local work for a new code leaf before execution starts. Closure preview checks the saved Git receipt for the exact execution, commit, repository revision and target branch without fetching refs. An applicable owner revocation blocks that receipt.

In the compatibility API, GET /tickets/{id}/assessment and the CLI command `assessment TICKET_UUID` return remaining_gates and, for open parents, child_blockers. Each blocker has ticket_id, key, state, reason, explanation and action. A done child may still have missing evidence or a changed context. Resolve the specific reason, refresh the preview, and submit explicit acceptance for the current result. The preview does not authorize a live closure.
