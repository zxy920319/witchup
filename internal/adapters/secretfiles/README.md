# WU-021 · Server keys and client reauthorization

MIG-03 and OPS-03. This is the M2 migration boundary. The standalone adapter and its synthetic tests do not activate a production issuer, change the preview server, or revoke access on an installed desktop.

## Migration gate

Use only the offline logical projection documented in [the trial import](../../../cmd/legacy-import/README.md). Never mount the Windows profile, DPAPI files, launcher credentials or live database on Core. No decrypt-and-copy path exists. Owner cookies, credential tables, token grants, old verifiers, device bindings and local grants have no authority after import. A historical token_id is an identifier only. Keep the Windows client store under its user's DPAPI protection.

The exporter scans decoded content before writing a bundle. The Go import checks the bundle and invokes the migration bridge before opening PostgreSQL. Both reject known credential fields, legacy agent/session and proposed device token patterns, private key headers, and standard DPAPI header markers including in decoded attachment bytes. This is a conservative check for known formats. It can flag examples and cannot identify every arbitrary password, obfuscation or encrypted container. Do not waive matches or edit the source database. Stop, isolate the backup, record the affected object ID privately, revoke any exposed secret and agree on a corrected export with the Owner. Keep raw values out of logs, audit events, issues, command lines and CI.

## Linux provisioning and rotation

1. Provision an immutable generation on an encrypted host using a restricted service credential mount. Use a trusted absolute path with administrator-controlled ancestors. Mount a dedicated directory (0500 or 0700) containing only verifier.key and signing.key. Each file holds 32 independent cryptographically random bytes, with no text encoding or newline. Require service UID ownership and 0400 or 0600 permissions. Mount read-only to a dedicated non-root service. Never source keys from repository files, environment values or database rows.
2. Load the complete generation once at startup. Missing, shared, linked, malformed or duplicate files must stop startup. The signing key is reserved for the future signing layer. Device token lookups use HMAC-SHA256 with the verifier key and a device-specific domain. The proposed format is wu2_ plus 64 lowercase hex characters from 32 random bytes. Only the digest reaches the lookup. Fetch current agent grants, expiry and revocation for every authority check. Never reuse the owner session verifier for an agent.
3. For rotation, stage a separate generation and verify sealed recovery first. Quiesce requests and workers, retire affected sessions, credentials and outstanding signed actions, switch the whole mount and restart all consumers. Never edit a live generation in place. Verify that every replica rejects an old token and that a newly authorized test device can perform only its granted action. Keep issuance closed if any check fails. Roll back binaries only with compatible fresh keys. Never fall back to a revoked generation.
4. Record operation ID, non-secret generation label, operator, device IDs, reason, time and result. Rotate at migration and on suspected disclosure or loss of key custody. Revoke a single lost device at its credential record without rotating unaffected devices.

## Backup custody

An isolated offline process gets a separate dedicated private mount containing only backup.key under the same ownership, length and permission checks. Generate it independently and keep it in separate encrypted escrow restricted to recovery operators. Never install it in the Core service or package it with the database, client profiles or sealed files. For the offline process, provision separate protected copies under its UID. No shared mounts with live workers.

SealBackup encrypts the verifier and signing generation with AES-256-GCM, a fresh random nonce and versioned associated data. Store the sealed artifact outside the database backup with its generation ID, recovery key ID and authenticated inventory. Confirm the expected generation against that inventory during an isolated recovery. RecoverBackup authenticates the envelope but cannot detect substitution of an older valid artifact on its own. For backup key rotation, recover offline, reseal under a fresh independent key, verify the round trip, then retire the previous escrow only after all retained backups have been accounted for. Stop on missing custody or authentication failure. Never reinstall retired authentication keys after restore. The database backup itself and a measured restore drill are separate WU-022 work.

## Owner-controlled reissue at cutover

- Before freezing writes, inventory authorized device, agent, project and scope IDs. Confirm the owner recovery channel and keep the original service isolated for rollback. The trial must never revoke real users.
- At approved cutover, block the old endpoint, revoke old owner sessions, agent tokens and child session credentials, and retire local bindings. Verify rejection at both boundaries. Bootstrap the Owner independently over the configured trusted HTTPS origin (WU-029). Do not accept localhost, cookies or browser state as migration proof.
- Register each device and provider afresh (WU-030). The Owner confirms the target identity and least-privilege project scopes. Issue one fresh expiring credential per approved device through the one-time secure channel (WU-031). Store its keyed verifier only. Never copy a token between devices.
- Reconnect each CLI to the confirmed HTTPS endpoint using fresh login (WU-032). Save the new credential only in the client's protected store. Require fresh session binding and explicit review of interrupted work. Test identity, read scope, denial outside scope and revocation before opening writes. No automatic replay.
- Fail closed on any mismatch. Before writes resume, the Owner may revert to the isolated old service with fresh credentials. After new writes, freeze and reconcile data before rollback. Never enable both writers.

## Evidence

Run `go test ./internal/adapters/secretfiles` on Linux for mount checks, rotation, authorization, tamper rejection and offline rewrap. Other systems reject file loading and can run the authority tests. Run `node --test internal/adapters/legacy/credential-scan.test.mjs` and the WU-020 fixture checks with locked Node dependencies for both migration gates.
