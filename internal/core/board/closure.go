package board

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/zxy920319/witchup/internal/core/executioncontext"
)

var ErrClosureStale = errors.New("ANCESTOR_CLOSURE_STALE")

func matchesDependency(d executioncontext.Dependency, completion, closure string) bool {
	if d.CompletionID != nil {
		return d.ClosureID == nil && closure == "" && completion != "" && completion == *d.CompletionID
	}
	return d.ClosureID != nil && completion == "" && closure != "" && closure == *d.ClosureID
}

func (p *Project) startAncestors(id string) {
	for ; id != ""; id = p.tickets[id].ParentID {
		t := p.tickets[id]
		if t.Column == ProgressColumn {
			continue
		}
		// Moving the card does not resolve its administrative block.
		if t.State != Blocked {
			t.State = InProgress
		}
		t.Column = ProgressColumn
		p.saveExecutionTicket(t, "parent.started", "")
	}
}

func (p *Project) reopen(t *Ticket) {
	t.State, t.Column = Todo, TodoColumn
	if t.ClosureValid {
		t.State, t.Column = InProgress, ProgressColumn
	}
	t.ClosureValid = false
	t.CompletionID, t.ClosureID = "", ""
	if t.AssigneeID != "" {
		t.AssignmentEpoch++
		t.AssigneeID, t.PrimarySessionID = "", ""
		delete(p.work.participants, t.ID)
	}
}

type ClosureInput struct {
	ID, SnapshotID, Signature, Summary string
	Acceptance                         []AcceptanceResult
	At                                 time.Time
}
type Closure struct {
	ClosureInput
	TicketID, OwnerID string
	Valid             bool
	TaskVersion       uint64
}
type ClosureBlocker struct {
	TicketID, Key               string
	State                       State
	Reason, Explanation, Action string
}
type ClosurePreview struct {
	Diagnostics             []ClosureBlocker
	Signature               string
	AwaitingOwner, Eligible bool
	Blockers                []string
}

// ParentIntegration is supplied by the server for a merged code parent.
// The receipt must cover the exact target and reviewed descendant set.
type ParentIntegration interface {
	RequireParentIntegration(ticketID, snapshotID, signature string, target DeliveryTarget) error
}

func (p *Project) Closure(ticketID, id string) (Closure, error) {
	p.work.mu.Lock()
	defer p.work.mu.Unlock()
	c, ok := p.work.closures[id]
	if !ok || c.TicketID != ticketID {
		return Closure{}, ErrNotFound
	}
	t := p.tickets[ticketID]
	c.Valid = t.ClosureValid && t.ClosureID == id && t.State == Done
	c.Acceptance = slices.Clone(c.Acceptance)
	return c, nil
}

// Contexts are authoritative inputs resolved for the parent and descendants.
// Readiness for owner review is independent of evidence checks at submission.
func (p *Project) PreviewClosure(id string, contexts map[string]executioncontext.Content) (ClosurePreview, error) {
	p.work.mu.Lock()
	defer p.work.mu.Unlock()
	return p.previewClosure(id, contexts)
}

func (p *Project) previewClosure(id string, contexts map[string]executioncontext.Content) (ClosurePreview, error) {
	parent, ok := p.tickets[id]
	if !ok {
		return ClosurePreview{}, ErrNotFound
	}
	if p.details.Archived || p.ticketVisible(parent) != nil {
		return ClosurePreview{}, ErrArchived
	}
	for cursor := id; cursor != ""; cursor = p.tickets[cursor].ParentID {
		if p.tickets[cursor].State == Cancelled {
			return ClosurePreview{}, ErrInvalidScope
		}
	}
	children := map[string][]string{}
	for _, t := range p.tickets {
		children[t.ParentID] = append(children[t.ParentID], t.ID)
	}
	if len(children[id]) == 0 {
		return ClosurePreview{}, ErrParentNotExecutable
	}
	var out ClosurePreview
	h := sha256.New()
	enc := json.NewEncoder(h)
	if err := enc.Encode([]any{parent.ID, parent.TaskVersion, parent.CompletionGate}); err != nil {
		return ClosurePreview{}, err
	}
	leaves, activeChildren, codeLeaves := 0, 0, 0
	ready := true
	queue := []string{id}
	for len(queue) > 0 {
		root := queue[0]
		queue = queue[1:]
		slices.Sort(children[root])
		for _, key := range children[root] {
			t := p.tickets[key]
			if t.Archived || t.State == Cancelled {
				continue
			}
			if root == id {
				activeChildren++
				ready = ready && t.State == Done
			}
			// Stable order and versioned identities prevent accepting an older preview.
			if err := enc.Encode([]any{key, root, t.CompletionGate, t.Version, t.TaskVersion, t.State, t.CompletionID, t.ClosureID}); err != nil {
				return ClosurePreview{}, err
			}
			block := func(reason, explanation, action string) {
				out.Blockers = append(out.Blockers, key)
				out.Diagnostics = append(out.Diagnostics, ClosureBlocker{key, t.Key, t.State, reason, explanation, action})
			}
			if t.State != Done || p.ticketHasActive(key) {
				block("DEPENDENCY_NOT_DONE", "Child is unfinished or still running", "Finish the child and its execution")
				if len(children[key]) > 0 {
					queue = append(queue, key)
				}
				continue
			}
			var snapshot string
			if len(children[key]) > 0 {
				queue = append(queue, key)
				if t.ClosureValid {
					snapshot = p.work.closures[t.ClosureID].SnapshotID
				}
			} else {
				leaves++
				done := p.work.completions[t.CompletionID]
				snapshot = done.SnapshotID
				if t.Kind == Code {
					codeLeaves++
					view := p.deliveryView(done, deliveryTarget(contexts[key].Repository))
					if view.Validity == "review_required" {
						block("REVIEW_REQUIRED", "Result rejected or integration revoked", "Review the current result and restore valid evidence")
						continue
					}
					requireMerge := t.CompletionGate == Merged
					for ancestor := root; ancestor != ""; ancestor = p.tickets[ancestor].ParentID {
						requireMerge = requireMerge || p.tickets[ancestor].CompletionGate == Merged
						if ancestor == id {
							break
						}
					}
					if requireMerge && (!done.IntegrationVerified || view.Integration.Source != "git_verified") {
						block("MERGE_CONFIRMATION_REQUIRED", "No verified integration for current target", "Verify the result on its required branch")
						continue
					}
				}
			}
			ctx := contexts[key]
			if snapshot == "" {
				block("RESULT_MISSING", "No valid completion or closure", "Check the accepted result and closure history")
				continue
			}
			if p.checkContext(t, ctx) != nil {
				block("CONTEXT_STALE", "Task or dependency changed", "Reconcile the current requirements and results")
				continue
			}
			hash, err := p.work.contexts.ClosureHash(ctx, snapshot)
			if err != nil {
				block(err.Error(), "Accepted evidence differs from current context", "Compare the accepted snapshot and current task")
				continue
			}
			if err := enc.Encode(hash); err != nil {
				return ClosurePreview{}, err
			}
		}
	}
	out.Signature = fmt.Sprintf("%x", h.Sum(nil))
	out.AwaitingOwner = parent.State != Done && activeChildren > 0 && ready
	if leaves == 0 || parent.CompletionGate == Merged && parent.Kind != Code && codeLeaves == 0 {
		out.Blockers = append(out.Blockers, id)
	}
	out.Eligible = out.AwaitingOwner && (parent.State == Todo || parent.State == InProgress) && len(out.Blockers) == 0
	return out, nil
}

func (p *Project) CloseParent(match TicketMatch, actor Actor, in ClosureInput, contexts map[string]executioncontext.Content, gate ParentIntegration) (Closure, error) {
	p.work.mu.Lock()
	defer p.work.mu.Unlock()
	if !hasText(actor.OwnerID) || actor.SessionID != "" {
		return Closure{}, ErrForbidden
	}
	if !hasText(in.ID) || !hasText(in.Summary) || in.At.IsZero() || !(Submission{ID: in.ID, Summary: in.Summary, Acceptance: in.Acceptance}).withinLimits() {
		return Closure{}, ErrInvalid
	}
	in.Acceptance = slices.Clone(in.Acceptance)
	current := contexts[match.ID]
	validate := func() (Ticket, error) {
		t, err := p.matchTicket(match)
		if err != nil {
			return Ticket{}, err
		}
		if _, exists := p.work.closures[in.ID]; exists {
			return Ticket{}, ErrVersion
		}
		if t.State != InProgress && t.State != Todo || p.ticketHasActive(t.ID) {
			return Ticket{}, ErrInvalid
		}
		if err := p.checkContext(t, current); err != nil {
			return Ticket{}, err
		}
		if err := p.work.contexts.RequireCurrent(current, in.SnapshotID); err != nil {
			return Ticket{}, err
		}
		if _, err := validateAcceptance(current.Ticket.Definition.Acceptance, in.Acceptance); err != nil {
			return Ticket{}, err
		}
		preview, err := p.previewClosure(t.ID, contexts)
		if err != nil {
			return Ticket{}, err
		}
		if in.Signature != preview.Signature {
			return Ticket{}, ErrClosureStale
		}
		if !preview.Eligible {
			return Ticket{}, ErrDependencyNotDone
		}
		return t, nil
	}
	t, err := validate()
	if err != nil {
		return Closure{}, err
	}
	if t.Kind == Code && t.CompletionGate == Merged {
		if gate == nil || current.Repository == nil {
			return Closure{}, ErrMergeConfirmationRequired
		}
		err = func() error {
			p.work.mu.Unlock()
			defer p.work.mu.Lock()
			return gate.RequireParentIntegration(t.ID, in.SnapshotID, in.Signature, deliveryTarget(current.Repository))
		}()
		if err != nil {
			return Closure{}, err
		}
		if t, err = validate(); err != nil {
			return Closure{}, err
		}
	}
	in.At = in.At.UTC()
	record := Closure{ClosureInput: in, TicketID: t.ID, OwnerID: actor.OwnerID, TaskVersion: t.TaskVersion}
	p.work.closures[in.ID] = record
	t.State, t.Column, t.ClosureValid, t.ClosureID = Done, DoneColumn, true, in.ID
	p.saveExecutionTicket(t, "parent.closed", in.Summary)
	p.invalidate("Child closure accepted: "+in.ID, t.ParentID)
	record.Valid = true
	record.Acceptance = slices.Clone(record.Acceptance)
	return record, nil
}

// RemoveParentMergeRequirement changes the parent's policy only. The task
// definition and accepted child outputs keep their original versions.
// Versioned previews still become stale and the event records both gates.
func (p *Project) RemoveParentMergeRequirement(match TicketMatch, actor Actor, reason string) (Ticket, error) {
	p.work.mu.Lock()
	defer p.work.mu.Unlock()
	if !hasText(actor.OwnerID) || actor.SessionID != "" {
		return Ticket{}, ErrForbidden
	}
	t, err := p.matchTicket(match)
	if err != nil {
		return Ticket{}, err
	}
	if p.details.Archived || p.ticketVisible(t) != nil {
		return Ticket{}, ErrArchived
	}
	if t.CompletionGate != Merged || !hasText(reason) || (t.State != Todo && t.State != InProgress) {
		return Ticket{}, ErrInvalid
	}
	for id := t.ParentID; id != ""; id = p.tickets[id].ParentID {
		if p.tickets[id].State == Cancelled || p.tickets[id].State == Done {
			return Ticket{}, ErrInvalidScope
		}
	}
	for _, child := range p.tickets {
		if child.ParentID == t.ID {
			t.CompletionGate = WorkCompleted
			return p.saveExecutionTicket(t, "ticket.merge_requirement_removed", "merged -> work_completed: "+reason), nil
		}
	}
	return Ticket{}, ErrParentNotExecutable
}
