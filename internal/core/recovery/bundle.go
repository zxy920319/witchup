package recovery

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/zxy920319/witchup/internal/core/authority"
	"github.com/zxy920319/witchup/internal/core/canonical"
)

// MigrationLimit applies only to the offline SQLite migration command.
const MigrationLimit = 64 << 20

const BundleLimit = MaxBytes - 1024
const collections = "projects nodes tickets specs spec_revisions instructions instruction_revisions sessions decisions deliveries session_events provider_requests tool_manifests tool_readiness references attachments retrospectives closures instruction_acks agents executions contexts progress delivery_reports confirmations events workspaces principals repositories dependencies assignment_history completions artifacts execution_acks messages tool_syncs retro_actions idempotency_history attachment_blobs knowledge_candidates candidate_revisions retrospective_revisions spec_import_sources tool_manifest_revisions tool_environment_reports execution_ack_reports turn_bindings history_observations binding_history hierarchy_events identity_events provider_effects activity_boundaries tool_sync_authorizations"

// Graph is a required adapter for strict schema-2 row and relationship checks,
// including historical references and the credential-free export projection.
type Graph interface {
	Validate(bundle []byte) error
	Markdown(bundle []byte) ([]byte, error)
}

type Preview struct {
	SchemaVersion int      `json:"schema_version"`
	Hash          string   `json:"preview_hash"`
	Objects       int      `json:"object_count"`
	CanApply      bool     `json:"can_apply"`
	Warnings      []string `json:"warnings"`
}
type Report struct {
	SchemaVersion     int    `json:"schema_version"`
	ID                string `json:"report_id"`
	Restored          int    `json:"restored_objects"`
	SessionsUnbound   int    `json:"sessions_unbound"`
	ExecutionsStopped int    `json:"executions_stopped"`
}

// Target must check emptiness and save the receipt atomically with restoration.
// It retains the target owner, unbinds sessions, stops active executions and
// restores no credentials, grants, leases, replay entries or live effects.
// An exact retry returns the prior receipt, even on a now nonempty target.
type Target interface {
	Empty(workspace, owner string) (bool, error)
	Restore(workspace, owner, key, hash string, bundle []byte) (Report, error)
}

// Snapshot supplies only the selected legacy projection under a read transaction.
type Snapshot func(workspace, project string) (payload []byte, err error)

type Transfer struct {
	Graph  Graph
	Decode Decoder
	mu     sync.Mutex
	times  map[string]string
	order  []string
}

func checkImages(payload map[string]any, decode Decoder) error {
	attachments := map[string]map[string]any{}
	for _, entry := range payload["attachments"].([]any) {
		m, _ := entry.(map[string]any)
		id := str(m["id"])
		if id == "" || attachments[id] != nil {
			return ErrInvalid
		}
		attachments[id] = m
	}
	for _, entry := range payload["attachment_blobs"].([]any) {
		blob := object(entry, "attachment_id", "sha256", "content_base64")
		id := str(blob["attachment_id"])
		m := attachments[id]
		if m == nil {
			return ErrInvalid
		}
		encoded := str(blob["content_base64"])
		data, err := base64.StdEncoding.Strict().DecodeString(encoded)
		if err != nil || base64.StdEncoding.EncodeToString(data) != encoded || integer(m["byte_length"]) != len(data) || digest(data) != m["sha256"] || blob["sha256"] != m["sha256"] {
			return ErrChecksum
		}
		dims, err := inspect(decode, str(m["media_type"]), data)
		if err != nil {
			return err
		}
		if dims != (Dimensions{integer(m["width"]), integer(m["height"]), integer(m["frames"])}) {
			return ErrChecksum
		}
		delete(attachments, id)
	}
	if len(attachments) > 0 {
		return ErrInvalid
	}
	return nil
}

func manifest(payload map[string]any, project string) ([]any, int, error) {
	names := strings.Fields(collections)
	if len(payload) != len(names) {
		return nil, 0, ErrInvalid
	}
	var entries []any
	count := 0
	for _, name := range names {
		rows, ok := payload[name].([]any)
		if !ok {
			return nil, 0, ErrInvalid
		}
		count += len(rows)
		if count > 100000 {
			return nil, 0, ErrLimit
		}
		if project != "" && name == "projects" && len(rows) != 1 {
			return nil, 0, ErrDenied
		}
		for _, v := range rows {
			row, ok := v.(map[string]any)
			if !ok {
				return nil, 0, ErrInvalid
			}
			if project != "" && (name == "projects" && row["id"] != project || row["project_id"] != nil && row["project_id"] != project) {
				return nil, 0, ErrDenied
			}
		}
		hash, err := hashValue(rows)
		if err != nil {
			return nil, 0, err
		}
		entries = append(entries, map[string]any{"collection": name, "count": json.Number(fmt.Sprint(len(rows))), "sha256": hash})
	}
	return entries, count, nil
}

func (t *Transfer) validate(doc map[string]any, project string, limit int) ([]byte, Preview, error) {
	if integer(doc["schema_version"]) != 2 || t.Graph == nil {
		return nil, Preview{}, ErrInvalid
	}
	if _, err := time.Parse(time.RFC3339Nano, str(doc["exported_at"])); err != nil {
		return nil, Preview{}, ErrInvalid
	}
	payload, _ := doc["payload"].(map[string]any)
	expected, n, err := manifest(payload, project)
	if err != nil {
		return nil, Preview{}, err
	}
	hashes := map[string]string{}
	for _, e := range expected {
		m := e.(map[string]any)
		hashes[str(m["collection"])], _ = hashValue(m)
	}
	entries, _ := doc["manifest"].([]any)
	for _, e := range entries {
		m := object(e, "collection", "count", "sha256")
		name := str(m["collection"])
		hash, err := hashValue(m)
		if err != nil || hashes[name] != hash {
			return nil, Preview{}, ErrChecksum
		}
		delete(hashes, name)
	}
	if len(hashes) != 0 {
		return nil, Preview{}, ErrChecksum
	}
	raw, err := canonical.Encode(doc)
	if err != nil {
		return nil, Preview{}, ErrInvalid
	}
	if len(raw) > limit {
		return nil, Preview{}, ErrLimit
	}
	if err := checkImages(payload, t.Decode); err != nil {
		return nil, Preview{}, err
	}
	if err := t.Graph.Validate(slices.Clone(raw)); err != nil {
		return nil, Preview{}, err
	}
	return raw, Preview{SchemaVersion: 2, Hash: digest(raw), Objects: n, Warnings: []string{"恢复会停用会话与活跃执行，保留历史作者；不会自动发送或重放任何 AI 请求。", "仅恢复到空工作空间；完整图片已在本机解码核对。"}}, nil
}

// ValidateBundle checks an offline logical export without granting access to a
// workspace. Online callers must still pass through prepare and owner checks.
func (t *Transfer) ValidateBundle(raw []byte) ([]byte, Preview, error) {
	return t.validateBytes(raw, MaxBytes, BundleLimit)
}

func (t *Transfer) ValidateMigration(raw []byte) ([]byte, Preview, error) {
	return t.validateBytes(raw, MigrationLimit, MigrationLimit)
}

func (t *Transfer) validateBytes(raw []byte, inputLimit, limit int) ([]byte, Preview, error) {
	if len(raw) > inputLimit {
		return nil, Preview{}, ErrLimit
	}
	value, err := parse(raw)
	if err != nil {
		return nil, Preview{}, err
	}
	return t.validate(object(value, "schema_version", "exported_at", "payload", "manifest"), "", limit)
}

func (t *Transfer) prepare(a Access, key string, raw []byte) (string, []byte, Preview, error) {
	owner, err := a.allow("", authority.OwnerOnly)
	if err != nil {
		return "", nil, Preview{}, err
	}
	if !uuid.MatchString(key) {
		return "", nil, Preview{}, ErrInvalid
	}
	data, p, err := t.ValidateBundle(raw)
	if err != nil {
		return "", nil, Preview{}, err
	}
	current, err := a.allow("", authority.OwnerOnly)
	if err != nil || current.ActorID != owner.ActorID {
		return "", nil, Preview{}, ErrDenied
	}
	return owner.ActorID, data, p, nil
}

func (t *Transfer) Preview(a Access, target Target, key string, raw []byte) (Preview, error) {
	if target == nil {
		return Preview{}, ErrInvalid
	}
	owner, _, p, err := t.prepare(a, key, raw)
	if err != nil {
		return Preview{}, err
	}
	p.CanApply, err = target.Empty(a.Workspace, owner)
	return p, err
}

func (t *Transfer) Apply(a Access, target Target, key, previewHash string, raw []byte) (Report, error) {
	if target == nil {
		return Report{}, ErrInvalid
	}
	owner, data, p, err := t.prepare(a, key, raw)
	if err != nil {
		return Report{}, err
	}
	if p.Hash != previewHash {
		return Report{}, ErrChecksum
	}
	return target.Restore(a.Workspace, owner, key, p.Hash, data)
}

// Keep export timestamps stable for unchanged payloads, matching the native
// 32-entry cache. Only content digests and timestamps are retained.
func (t *Transfer) timestamp(hash string, now time.Time) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.times == nil {
		t.times = map[string]string{}
	}
	if v, ok := t.times[hash]; ok {
		return v
	}
	if len(t.order) == 32 {
		delete(t.times, t.order[0])
		t.order = t.order[1:]
	}
	t.order = append(t.order, hash)
	t.times[hash] = now.UTC().Format("2006-01-02T15:04:05.000Z")
	return t.times[hash]
}

func (t *Transfer) Export(a Access, project string, markdown bool, source Snapshot) ([]byte, string, error) {
	owner, err := a.allow(project, authority.OwnerOnly)
	if err != nil {
		return nil, "", err
	}
	if markdown && project == "" || source == nil {
		return nil, "", ErrInvalid
	}
	raw, err := source(a.Workspace, project)
	if err != nil {
		return nil, "", err
	}
	if len(raw) > MaxBytes {
		return nil, "", ErrLimit
	}
	value, err := parse(raw)
	if err != nil {
		return nil, "", err
	}
	payload, _ := value.(map[string]any)
	entries, _, err := manifest(payload, project)
	if err != nil {
		return nil, "", err
	}
	hash, err := hashValue(payload)
	if err != nil {
		return nil, "", err
	}
	data, p, err := t.validate(map[string]any{"schema_version": json.Number("2"), "exported_at": t.timestamp(hash, a.Now()), "payload": payload, "manifest": entries}, project, BundleLimit)
	if err != nil {
		return nil, "", err
	}
	if markdown {
		data, err = t.Graph.Markdown(data)
		if err != nil {
			return nil, "", err
		}
		if len(data) > MaxBytes {
			return nil, "", ErrLimit
		}
		p.Hash, err = hashValue(string(data))
		if err != nil {
			return nil, "", err
		}
	}
	current, err := a.allow(project, authority.OwnerOnly)
	if err != nil || current.ActorID != owner.ActorID {
		return nil, "", ErrDenied
	}
	return data, fmt.Sprintf("\"export-%s\"", p.Hash), nil
}
