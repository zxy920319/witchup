# Family Calendar implementation backlog
Decision: 2026-12-12. Research is parallel, not a delivery gate.
## Technical baseline
Existing Go/Chi/pgx/Goose/PostgreSQL; Go time and tzdata; golang-ical for ICS; rrule-go provisional for recurrence, isolated behind an interface. Pin versions after a focused compatibility/license/maintenance check. Go worker with persistent reminder records; MagicMirror default Calendar read-only; HA webhook notifications. Pi 4 local-first. Family members have equal business permissions, basic authentication retained. Existing Witchup UI/minimal forms or API for editing and completion; dedicated calendar UI deferred.
## Delivery tickets
| ID | Goal | Dependencies | Acceptance |
|---|---|---|---|
| CAL-01 | Time-box library spike (half day target) | none | Verify current releases/licenses, Go compatibility, ARM64 build, ICS round trip, daily/weekly/fortnightly/monthly recurrence and Europe/Dublin DST. If recurrence library fails, isolate it and use bounded basic recurrence implementation or alternative; do not block CRUD or feed work. |
| CAL-02 | Minimal event/task model and API | none | Define shared event vs executable task, stable IDs, task references, all-day dates, timezone, completion and basic auth. |
| CAL-03 | Persistence and production wiring | CAL-02 | pgx/Goose migrations, atomic writes, restart recovery, existing tests pass. |
| CAL-04 | Shared CRUD and completion | CAL-03 | Equal household business permissions, minimal edit path, idempotent completion and concurrent update tests. |
| CAL-05 | Read-only ICS and MagicMirror | CAL-04; ICS portion of CAL-01 | GET/HEAD, revocable scoped token, stable UID, UTF-8/CRLF, bounded window, no project data leakage; 503 on storage failure; default MagicMirror module displays changes on next successful poll, target 5 min. Non-recurring events ship first. |
| CAL-06 | Recurrence and exceptions | CAL-04; recurrence portion of CAL-01 | Fixed schedule vs completion-relative semantics, single occurrence completion/cancel/reschedule, stable identity, Dublin DST and all-day tests; feed uses same occurrence engine. |
| CAL-07 | Durable reminders and HA adapter | CAL-04 | Persist due reminders, bounded retries, stable IDs, restart recovery, cancel/reschedule, HA webhook; integrate recurrence after CAL-06; document at-least-once delivery. |
| CAL-08 | Pi 4 deployment validation | CAL-05–07 | ARM64, 24h coexistence, WAN disconnected LAN operation, backup/restore, no public exposure; record measured resource usage. |
## Parallel engineering research (not dependencies)
RES-01 Vikunja task lifecycle and recurrence; RES-02 reminders and transactions/concurrency; RES-03 events, testing and protocols. Record pinned source SHA, links, trade-offs, ADOPT/ADAPT/DEFER/REJECT in docs/research/. Findings may generate separate improvement tickets; no automatic changes to delivery scope. Do not copy AGPL source without license review.
## Deferred
Dedicated calendar UI, fine-grained household roles, assignment rotation, CalDAV server, bidirectional sync, additional services. No main merge or production deployment without approval.
