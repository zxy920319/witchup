# Core HTTP contract

[OpenAPI](openapi.json) describes the health endpoints, the project name preview and reusable v1 error and conditional-write components. The request URI selects the API version. A different version returns HTTP 404 with `UNSUPPORTED_API_VERSION` in the standard error envelope. Clients can report this error without retrying.

Regenerate the checked-in Go client with `go generate ./internal/coreclient`. Run `go test ./...` to exercise the generated client against the live handler, including storage failure and unknown versions.

The legacy write fixture in [compat/project-update.json](compat/project-update.json) exercises the real legacy API with isolated SQLite. Run `node --test apps/api/test/core-v2-contract.test.ts` from the repository root. The fixture records response status, error body, ETag and persisted effects for missing preconditions, successful writes, replay, key reuse and stale updates. Run `go test ./internal/core -run TestProjectUpdateFixture` to replay the same cases against the Go handler.

Health responses are plain status objects. The error and conditional-write components are for migrated business operations. By default, project writes return 401. For an isolated loopback test, supply a fresh random process-only `WITCHUP_CORE_FIXTURE_TOKEN` to the development binary and use it as a bearer token. Never reuse installed credentials. The fixture identity expires after one hour and can only rename the empty in-memory project `00000000-0000-4000-8000-000000000001` via `PATCH /api/v1/projects/{id}`. Its initial name is Original and its first ETag is `"project-00000000-0000-4000-8000-000000000001-v1"`. Send only the name property, a UUID Idempotency-Key and the quoted If-Match value. Restarting discards the project and replay records. Other project fields, durable storage and live login remain outside this preview.

## Authorization primitives

Project handlers resolve the workspace, project, operation scope, and any target session on the server before calling the authority policy. The credential verifier supplies the current identity and grant state. Audit records capture the decision and actor without credential material. The policy tests use test identities. Browser login, secure credential storage, and production audit persistence are later integration work.

## Board domain fixture

The Go project aggregate keeps classification and ticket hierarchy changes together with their events. Guarded moves preserve inherited classifications and reject cycles. Archiving hides branches while preserving their records. Capturing an Idea stores the note; an explicit conversion creates its linked ticket.

The Go and legacy SQLite tests replay the same [board hierarchy fixture](compat/board-hierarchy.json). The aggregate is process-local and intended for the M1 port. The production persistence and HTTP entry points are integrated with subsequent acceptance work.

## Versioned project context

Instructions and Specs publish immutable revisions with an explicit current pointer. Draft edits leave the published revision intact. Imported Specs keep the original text and source Reference snapshot. Reference links are scoped to the project, and URL References require a hostname. Archiving a Spec checks for unfinished tickets linked to it within the same project transaction. Decisions retain their per-ticket history.

Tool manifests store pinned source, version, checksum, and adapter metadata. Credential-bearing tool URLs are rejected and credentials stay outside the manifest. The [publication fixture](compat/versioned-requirements.json) runs against both Go and legacy SQLite.

## Execution context and evidence

The Go context ledger captures canonical snapshots of resolved requirements and repository configuration. Starting an execution or acknowledging a new snapshot binds it to the assigned session and the reported checkout base SHA. Submission checks compare both the snapshot and the latest acknowledgement with the current context. Existing snapshots and acknowledgement history remain readable.

Go and the legacy canonical encoder verify the same [context digest fixture](compat/execution-context.json). Evidence ports distinguish agent reports, local tests, Owner confirmations, and legacy records from observations obtained through server-bound verification adapters. The ledger is process-local. HTTP execution routes, durable persistence, and provider verification are subsequent integration work.

## Ownership and execution lifecycle

The Go board records the primary assignment and linked sessions separately.
Claims compare the ticket version and assignment epoch before writing. Linked
sessions can run in separate workspaces, but each execution stays bound to its
own session. Progress, blocking, resuming, stopping, and handoff leave a recorded
execution history. Ending a session releases its runs and cannot accept a result.

Completion stops any remaining runs on that ticket and releases their workspaces.
The other sessions remain available. A handoff records `handed_off`.
Each submission allows up to 4,096 entries per collection and 1 MiB of text in total.
Result submission checks the current acknowledged snapshot and exact workspace
baseline before storing an immutable completion. Human acceptance and merge
gates require evidence from separately bound server checks. Completing a leaf
leaves its parent open for explicit owner acceptance.

## Acceptance and delivery history

Starting a child moves its ancestors into the progress column. A claim alone
leaves them unchanged. Once all effective children finish, the parent awaits
owner acceptance. A cancelled or archived subtree contributes no work.
The [shared parent fixture](compat/parent-acceptance.json) records the legacy
To Do column and Core's In Progress column separately. Core follows revision 1
of the published Witchup Spec 父卡自动进入进行中与用户验收
(`64832bf6-af39-4e58-a1d5-138484f55ffa`, revision 1, story 23). Invalidation
records the reason and returns accepted ancestors to In Progress. Starting a
child preserves an existing parent block until it is explicitly resolved.

Closure checks the current parent snapshot, criteria, descendant signature
and applicable merge evidence. For completed general work, a later revision
of an existing publication or a first repository binding can be reconciled.
The same ticket definition, dependency results, specification IDs and existing
target are still required. Execution snapshots remain strict. A fresh preview
binds the current context to the decision. Owner rejection reopens the current
leaf and invalidates ancestor closures. Previous decisions remain readable by ID.

An owner can remove a parent merge requirement (ticket.merge_requirement_removed).
This policy change preserves child gates, revocations and the need for explicit
acceptance. The compatibility API uses ticket PATCH. The Go board exposes
RemoveParentMergeRequirement in process only. Neither grants authority to
override a blocker or delegate an owner decision.

ClosurePreview.Diagnostics and the compatibility API's parent assessment
child_blockers identify a ticket, key, state, reason, explanation and suggested
action. The CLI assessment command returns the API response including
remaining_gates. The [reason list](compat/closure-reasons.json) defines priority
for multiple findings on one ticket, highest first. A read uses one snapshot.
A later closure rechecks current evidence and can reject a stale preview.
A dependency identifies either a leaf completion or a valid parent closure.

The process-local board records reports separately from owner confirmations.
The delivery view matches the execution and commit, and checks repository,
configuration revision and branch for integration. Review, integration,
deployment and runtime observations remain independent.

Snapshot-based integration confirmations require the execution's acknowledged
snapshot and pinned repository, branch and configuration revision. For a completed
result, an owner can instead record a separate manual decision by explicitly
supplying the exact commit and current repository tuple. This decision cannot
transfer a Git receipt to another target. Revocation suppresses the previous
verification and leaves only a matching report or an unknown state. A closed
parent must be reopened before moving, reclassifying or archiving it.

Missing delivery evidence reads as `unknown`. An owner records a revert as an integration
revocation (`revoked`) with a reason. This flags the result
as `review_required` and preserves its history. No live provider polling,
deployment, production data changes or new HTTP routes are involved.

## Retrospectives and improvements (WU-014)

The [shared retrospective fixture](compat/retrospective.json) exercises the legacy
SQLite service and the process-local Go board. A retrospective keeps its source
scope, versioned evidence and author history, even when it yields no proposals.
A receipt alone can close a retrospective. Unlike the legacy API, Go requires
a nonblank body on the cited revision before it can support a proposal.
The caller supplies authenticated actors, verifies planning grants and resolves
authoritative document and repository versions. Owner review applies to a
specific proposal revision. For improvements, the owner confirms the full
action including placement and acceptance criteria. A planning session can
then create only that approved action. The server must use
`RecordOwnerDecision` only for authenticated owner decisions. Ordinary
decisions cannot authorize a retrospective, even with the same author ID.

An approved follow-up creates an ordinary Todo ticket. Its action key makes
identical retries safe. The ticket retains the approval link and its initial
acceptance criteria through execution. Server adapters must persist the approved
definition and use `Project.Improvement(ticketID)` to populate
`Content.Ticket.Definition`, taking editable description and dependencies from
the current ticket. Recording implementation requires
matching completion or closure evidence, or a current published original.
A repository report alone leaves verification pending. No new HTTP routes,
persistent storage or production writes are included.

## Attachments, drafts and recovery (WU-015, CORE-05)

Use the authenticated workspace and the server's project binding for each
operation. The server checks and audits the request, supplies fresh identities
through `Access.Current`, and serializes project writes with archive and grant
changes. Only the owner can upload or read original images. A project reader
can read Reference metadata. A planner can link an attachment in that project
or a relative path covered by a live project or session grant. The native
adapter records the check time and, for an available file, its size and
modification time under an opened directory root. It never grants a
directory based on a client path.

The [native draft fixture](compat/private-drafts.json) comes from the desktop
writer. The private file adapter uses a trusted, owner-specific profile
directory with one writer. It refuses to overwrite an unreadable or differently
owned store. Unknown Apply outcomes retain only the operation descriptor and
preview. Pending commands remain inert after reopening. Drafts are excluded
from logical exports.

The [schema-2 fixture](compat/recovery.json) was exported from an isolated
legacy SQLite workspace with one project and one PNG. The 54 collections,
15 records and original bytes are checked by Go and the SQLite restore test.
A snapshot adapter must supply the credential-free, project-filtered projection,
including only relevant history. Go verifies the manifest, original bytes and
metadata, binds Apply to the preview digest and rechecks authorization.
The target must atomically recheck emptiness and record its replay receipt.
Markdown is a project-only reading copy.

### Verification and boundaries

Run `go test ./...` for the Go contracts and restart tests. After `npm ci --ignore-scripts`, set `WITCHUP_LEGACY_PARITY=1` and run
`go test -count=1 ./internal/core/recovery` to exercise the strict legacy
graph, Markdown renderer and Sharp decoder through the isolated Node adapter.
Run `node --test apps/api/test/core-recovery.test.ts` for the SQLite round trip.

The M1 memory target exposes the unchanged source through `History` and a
separate inactive workspace view through `Restored`. Import retains the target
owner, restores the source locale, unbinds sessions, stops executions, blocks
interrupted tickets, expires unanswered provider requests and requires
reconciliation for uncertain deliveries. Neither view starts a runtime.
The preview and report use schema 2 and can round-trip in recovery drafts.
An unavailable Node runtime or missing dependency produces an adapter error
separate from invalid input. The bridge limits output and environment access.
Production persistence, HTTP wiring,
real device recovery and cutover remain outside this check. No WU-015
acceptance criteria were waived. Revert this change to remove the contracts.
