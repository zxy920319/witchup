// Package executioncontext captures published requirements and binds their
// acknowledgement to an execution. Callers authorize the execution and resolve
// the current same-project inputs within their transaction.
package executioncontext

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"
)

const maxSnapshotBytes = 512 * 1024

var (
	ErrInvalid            = errors.New("VALIDATION_FAILED")
	ErrNotFound           = errors.New("NOT_FOUND")
	ErrStale              = errors.New("CONTEXT_STALE")
	ErrTooLarge           = errors.New("CONTEXT_TOO_LARGE")
	ErrChecksum           = errors.New("CHECKSUM_MISMATCH")
	ErrAssignmentChanged  = errors.New("ASSIGNMENT_CHANGED")
	ErrWorkspaceBusy      = errors.New("WORKSPACE_BUSY")
	ErrActiveExecution    = errors.New("ACTIVE_EXECUTION")
	ErrTargetChanged      = errors.New("TARGET_CHANGED")
	ErrWorkBranchRequired = errors.New("WORK_BRANCH_REQUIRED")
)

// Content contains the resolved inputs for the legacy v2 context format.
type Content struct {
	SchemaVersion      int          `json:"schema_version"`
	Ticket             Ticket       `json:"ticket"`
	Instruction        Publication  `json:"instruction"`
	DefaultInstruction Publication  `json:"default_instruction"`
	Specs              []Spec       `json:"specs"`
	Dependencies       []Dependency `json:"dependencies"`
	Repository         *Repository  `json:"repository"`
	Ancestors          []Ancestor   `json:"ancestors"`
	ToolManifest       Manifest     `json:"tool_manifest"`
	ReferenceIDs       []string     `json:"reference_ids"`
}

type Ticket struct {
	ID              string     `json:"id"`
	Key             string     `json:"key"`
	TaskVersion     uint64     `json:"task_version"`
	AssignmentEpoch uint64     `json:"assignment_epoch"`
	Type            string     `json:"type"`
	Definition      Definition `json:"definition"`
	ParentTicketID  *string    `json:"parent_ticket_id"`
	SessionID       *string    `json:"session_id"`
}

type Definition struct {
	Description    string      `json:"description"`
	Scope          []string    `json:"scope"`
	OutOfScope     []string    `json:"out_of_scope"`
	Acceptance     []Criterion `json:"acceptance"`
	SpecIDs        []string    `json:"spec_ids"`
	DependsOnIDs   []string    `json:"depends_on_ids"`
	ResourceScopes []string    `json:"resource_scopes"`
}

type Criterion struct {
	ID           string `json:"id"`
	Text         string `json:"text"`
	Required     bool   `json:"required"`
	Verification string `json:"verification,omitempty"`
}

type Publication struct {
	Revision uint64 `json:"revision"`
	Body     string `json:"body"`
	SHA256   string `json:"sha256"`
}

type Spec struct {
	ID string `json:"id"`
	Publication
}

type Dependency struct {
	TicketID     string  `json:"ticket_id"`
	CompletionID *string `json:"completion_id"`
	ClosureID    *string `json:"closure_id"`
	ResultCommit *string `json:"result_commit"`
	Summary      string  `json:"summary"`
}

type Repository struct {
	ID                    string   `json:"id"`
	CanonicalURL          string   `json:"canonical_url"`
	IntegrationBranch     string   `json:"integration_branch"`
	ConfigurationRevision uint64   `json:"configuration_revision"`
	Aliases               []string `json:"aliases,omitempty"`
	MergeMethod           string   `json:"merge_method,omitempty"`
}

type Ancestor struct {
	TicketID    string     `json:"ticket_id"`
	TaskVersion uint64     `json:"task_version"`
	Definition  Definition `json:"definition"`
}

type Manifest struct {
	Revision uint64 `json:"revision"`
	SHA256   string `json:"sha256"`
}

type Snapshot struct {
	ID            string
	TicketID      string
	SHA256        string
	CreatedAt     time.Time
	CanonicalJSON []byte
}

// Ledger keeps process-local snapshots and acknowledgement history. The caller
// serializes operations with updates to the authoritative inputs.
type Ledger struct {
	snapshots   map[string]Snapshot
	snapshotIDs map[snapshotKey]string
	executions  map[string][]Acknowledgement
}

type snapshotKey struct{ ticketID, hash string }

func NewLedger() *Ledger {
	return &Ledger{
		snapshots:   make(map[string]Snapshot),
		snapshotIDs: make(map[snapshotKey]string),
		executions:  make(map[string][]Acknowledgement),
	}
}

func (l *Ledger) Capture(current Content, at time.Time) (Snapshot, error) {
	data, hash, err := encodeContent(current)
	if err != nil {
		return Snapshot{}, err
	}
	if at.IsZero() {
		return Snapshot{}, ErrInvalid
	}
	key := snapshotKey{current.Ticket.ID, hash}
	if id, ok := l.snapshotIDs[key]; ok {
		return l.Snapshot(current.Ticket.ID, id)
	}
	id, err := uuid.NewRandom()
	if err != nil {
		return Snapshot{}, err
	}
	snapshot := Snapshot{ID: id.String(), TicketID: current.Ticket.ID, SHA256: hash, CreatedAt: at.UTC(), CanonicalJSON: data}
	l.snapshots[snapshot.ID] = snapshot
	l.snapshotIDs[key] = snapshot.ID
	return l.Snapshot(snapshot.TicketID, snapshot.ID)
}

func (l *Ledger) Snapshot(ticketID, id string) (Snapshot, error) {
	snapshot, ok := l.snapshots[id]
	if !ok || snapshot.TicketID != ticketID {
		return Snapshot{}, ErrNotFound
	}
	snapshot.CanonicalJSON = bytes.Clone(snapshot.CanonicalJSON)
	return snapshot, nil
}

// RequireCurrent verifies a snapshot against the authoritative current inputs.
func (l *Ledger) RequireCurrent(current Content, id string) error {
	_, err := l.assertCurrent(current, id)
	return err
}

func (l *Ledger) assertCurrent(current Content, id string) (Snapshot, error) {
	snapshot, err := l.Snapshot(current.Ticket.ID, id)
	if err != nil {
		return Snapshot{}, err
	}
	_, hash, err := encodeContent(current)
	if err != nil {
		return Snapshot{}, err
	}
	if hash != snapshot.SHA256 {
		return Snapshot{}, ErrStale
	}
	return snapshot, nil
}

func encodeContent(current Content) ([]byte, string, error) {
	if current.SchemaVersion != 2 || current.Ticket.ID == "" || current.Ticket.TaskVersion == 0 {
		return nil, "", ErrInvalid
	}
	for _, pub := range []Publication{current.Instruction, current.DefaultInstruction} {
		if digest(pub.Body) != pub.SHA256 {
			return nil, "", ErrChecksum
		}
	}
	for _, spec := range current.Specs {
		if spec.ID == "" || spec.Revision == 0 {
			return nil, "", ErrInvalid
		}
		if digest(spec.Body) != spec.SHA256 {
			return nil, "", ErrChecksum
		}
	}
	current.Specs = append([]Spec{}, current.Specs...)
	slices.SortFunc(current.Specs, func(a, b Spec) int { return compareUTF16(a.ID, b.ID) })
	current.Dependencies = append([]Dependency{}, current.Dependencies...)
	slices.SortFunc(current.Dependencies, func(a, b Dependency) int { return compareUTF16(a.TicketID, b.TicketID) })
	current.ReferenceIDs = sortedIDs(current.ReferenceIDs)
	current.Ticket.Definition = normalizeDefinition(current.Ticket.Definition)
	current.Ancestors = append([]Ancestor{}, current.Ancestors...)
	for index := range current.Ancestors {
		current.Ancestors[index].Definition = normalizeDefinition(current.Ancestors[index].Definition)
	}
	if current.Repository != nil {
		repo := *current.Repository
		repo.Aliases = sortedIDs(repo.Aliases)
		if repo.MergeMethod == "merge" {
			repo.MergeMethod = ""
		}
		current.Repository = &repo
	}
	data, err := canonicalJSON(current)
	if err != nil {
		return nil, "", err
	}
	if len(data) > maxSnapshotBytes {
		return nil, "", ErrTooLarge
	}
	return data, digest(string(data)), nil
}

func normalizeDefinition(d Definition) Definition {
	d.Scope = append([]string{}, d.Scope...)
	d.OutOfScope = append([]string{}, d.OutOfScope...)
	d.Acceptance = append([]Criterion{}, d.Acceptance...)
	d.SpecIDs = append([]string{}, d.SpecIDs...)
	d.DependsOnIDs = append([]string{}, d.DependsOnIDs...)
	d.ResourceScopes = append([]string{}, d.ResourceScopes...)
	return d
}

func sortedIDs(ids []string) []string {
	copyIDs := append([]string{}, ids...)
	slices.SortFunc(copyIDs, compareUTF16)
	return slices.Compact(copyIDs)
}

// Legacy context lists use JavaScript's UTF-16 sort. Canonical JSON object
// keys are sorted separately by Unicode code point.
func compareUTF16(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

// ClosureHash binds the review to today's context. Historical general work
// keeps its publication history. A later publication is not a new task or
// result. Execution, dependency, ticket and acceptance checks stay strict.
func (l *Ledger) ClosureHash(current Content, id string) (string, error) {
	snapshot, err := l.Snapshot(current.Ticket.ID, id)
	if err != nil {
		return "", err
	}
	raw, hash, err := encodeContent(current)
	if err != nil {
		return "", err
	}
	if snapshot.SHA256 == hash {
		return hash, nil
	}
	if current.Ticket.Type != "general" {
		return "", ErrStale
	}
	var past, now Content
	if json.Unmarshal(snapshot.CanonicalJSON, &past) != nil || json.Unmarshal(raw, &now) != nil {
		return "", ErrInvalid
	}
	// Only forward publication changes on the same identifiers qualify.
	advance := func(a *Publication, b Publication) {
		if b.Revision > a.Revision {
			*a = b
		}
	}
	advance(&past.Instruction, now.Instruction)
	advance(&past.DefaultInstruction, now.DefaultInstruction)
	for i := range past.Specs {
		if i < len(now.Specs) && past.Specs[i].ID == now.Specs[i].ID {
			advance(&past.Specs[i].Publication, now.Specs[i].Publication)
		}
	}
	if past.Repository == nil {
		past.Repository = now.Repository
	}
	_, candidate, err := encodeContent(past)
	if err != nil || candidate != hash {
		return "", ErrStale
	}
	return hash, nil
}
