package board

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/zxy920319/witchup/internal/core/executioncontext"
)

func TestDeliveryDimensionsAndHistoricalValidity(t *testing.T) {
	p := workProject(t, Code)
	ticket, err := p.AddTicket(Ticket{ID: "code", Title: "Code"})
	requireOK(t, err)
	run, current := startWork(t, p, ticket, currentWork(ticket, "rules"), "one")
	input := codeSubmission(run)
	agent, owner := Actor{SessionID: "one"}, Actor{OwnerID: "owner"}
	done, err := p.Complete(runMatch(t, p, run), agent, input, current, &testResultEvidence{})
	requireOK(t, err)
	view := func() DeliveryView {
		v, err := p.Delivery(ticket.ID, done.ID, current.Repository)
		requireOK(t, err)
		return v
	}
	if v := view(); v.Review.State != "pending" || v.Integration.State != "confirmed_merged" || v.Deployment.State != "unknown" || v.Runtime.State != "unknown" {
		t.Fatal(v)
	}
	requireOK(t, p.EndSession(agent, "one", testTime.Add(2*time.Minute)))
	report := DeliveryInput{ID: "report", ExecutionID: run.Binding.ID, Dimension: Deployment, State: "reported_deployed", Commit: strings.Repeat("c", 40), Evidence: "log", At: testTime.Add(3 * time.Minute)}
	if err := p.ReportDelivery(Actor{SessionID: "two"}, report); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	before, err := p.Ticket(ticket.ID)
	requireOK(t, err)
	requireOK(t, p.ReportDelivery(agent, report))
	after, err := p.Ticket(ticket.ID)
	requireOK(t, err)
	if before.Version != after.Version {
		t.Fatal("unrelated report invalidated the current result")
	}
	if view().Deployment.State != "unknown" {
		t.Fatal("unrelated commit changed deployment")
	}
	confirm := DeliveryInput{ID: "confirm", CompletionID: done.ID, Dimension: Deployment, State: "confirmed_deployed", Evidence: "owner check", At: report.At}
	match := func() TicketMatch { card, err := p.Ticket(ticket.ID); requireOK(t, err); return ticketMatch(card) }
	if err := p.ConfirmDelivery(match(), agent, confirm, current); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	requireOK(t, p.ConfirmDelivery(match(), owner, confirm, current))
	report.ID, report.Commit, report.State = "later", done.Result.ResultCommit, "not_deployed"
	requireOK(t, p.ReportDelivery(agent, report))
	if v := view(); v.Deployment.Source != "owner_confirmed" || v.Deployment.State != "confirmed_deployed" || v.Review.State != "pending" {
		t.Fatal(v)
	}
	confirm.ID, confirm.State = "withdraw", "revoked"
	if err := p.ConfirmDelivery(match(), owner, confirm, current); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	confirm.Reason = "incorrect environment"
	requireOK(t, p.ConfirmDelivery(match(), owner, confirm, current))
	if view().Deployment.State != "not_deployed" {
		t.Fatal("report missing after revocation")
	}
	confirm.ID, confirm.Dimension, confirm.State, confirm.Reason = "review", Review, "accepted", ""
	requireOK(t, p.ConfirmDelivery(match(), owner, confirm, current))
	if view().Review.ActorID != "owner" {
		t.Fatal(view())
	}
	next := *current.Repository
	next.ConfigurationRevision++
	v, err := p.Delivery(ticket.ID, done.ID, &next)
	requireOK(t, err)
	if v.Integration.State != "unknown" || v.Review.State != "accepted" {
		t.Fatal(v)
	}
	report.ID, report.Dimension, report.State = "running", Runtime, "observed_running"
	requireOK(t, p.ReportDelivery(agent, report))
	if v := view(); v.Runtime.State != "observed_running" || v.Deployment.State != "not_deployed" {
		t.Fatal(v)
	}
	report.ID, report.Dimension, report.State = "original", Integration, "reported_merged"
	requireOK(t, p.ReportDelivery(agent, report))
	if v := view(); v.Integration.Source != "git_verified" {
		t.Fatal(v)
	}
	confirm.ID, confirm.Dimension, confirm.State, confirm.Reason = "revert", Integration, "reverted", "revert commit"
	confirm.SnapshotID = done.SnapshotID
	if err := p.ConfirmDelivery(match(), owner, confirm, current); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unsupported confirmation state: %v", err)
	}
	confirm.State = "revoked"
	requireOK(t, p.ConfirmDelivery(match(), owner, confirm, current))
	if v := view(); !v.Current || v.Validity != "review_required" || v.Integration.State != "reported_merged" || v.Review.State != "accepted" {
		t.Fatal(v)
	}
	history, err := p.DeliveryHistory(ticket.ID)
	requireOK(t, err)
	if len(history) != 8 || history[6].Target != deliveryTarget(current.Repository) {
		t.Fatal(history)
	}
	history[0].State = "changed"
	again, _ := p.DeliveryHistory(ticket.ID)
	if again[0].State == "changed" {
		t.Fatal("mutable history")
	}
}

func TestExplicitParentClosureAndRejection(t *testing.T) {
	var x struct {
		Parent, Child, Approval, Rejection   string
		BeforeAcceptance, AfterRejection     struct{ Core State }
		AfterAcceptance, ChildAfterRejection State
		ValidAfterRejection                  bool
	}
	data, err := os.ReadFile("../../../api/compat/parent-acceptance.json")
	requireOK(t, err)
	requireOK(t, json.Unmarshal(data, &x))
	p := workProject(t, General)
	parent, err := p.AddTicket(Ticket{ID: "parent", Title: x.Parent})
	requireOK(t, err)
	child, err := p.AddTicket(Ticket{ID: "child", Title: x.Child, ParentID: parent.ID})
	requireOK(t, err)
	ctx := currentWork(child, "rules")
	ctx.Ancestors = []executioncontext.Ancestor{{TicketID: parent.ID, TaskVersion: parent.TaskVersion}}
	run, ctx := startWork(t, p, child, ctx, "one")
	agent, owner := Actor{SessionID: "one"}, Actor{OwnerID: "owner"}
	done, err := p.Complete(runMatch(t, p, run), agent, submissionFor(run), ctx, nil)
	requireOK(t, err)
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	if parent.State != x.BeforeAcceptance.Core || parent.Column != ProgressColumn {
		t.Fatal("automatic parent acceptance")
	}
	pc := currentWork(parent, "rules")
	contexts := map[string]executioncontext.Content{parent.ID: pc, child.ID: ctx}
	preview, err := p.PreviewClosure(parent.ID, contexts)
	requireOK(t, err)
	details := p.Details()
	if err := p.UpdateProject(details.Version, details.Name, details.Description, true); !errors.Is(err, ErrActiveExecution) {
		t.Fatalf("archived pending project: %v", err)
	}
	if !preview.AwaitingOwner || !preview.Eligible {
		t.Fatal(preview)
	}
	request := ClosureInput{ID: "closure", SnapshotID: capture(t, p, pc), Signature: preview.Signature, Summary: x.Approval, Acceptance: done.Acceptance, At: testTime.Add(2 * time.Minute)}
	closeParent := func(a Actor) error {
		_, err := p.CloseParent(ticketMatch(parent), a, request, contexts, nil)
		return err
	}
	if err := closeParent(agent); !errors.Is(err, ErrForbidden) {
		t.Fatal(err)
	}
	request.Signature = "obsolete"
	if err := closeParent(owner); !errors.Is(err, ErrClosureStale) {
		t.Fatal(err)
	}
	request.Signature = preview.Signature
	ctx.Instruction.Revision++
	contexts[child.ID] = ctx
	if err := closeParent(owner); err == nil {
		t.Fatal("stale child")
	}
	ctx.Instruction.Revision--
	contexts[child.ID] = ctx
	requireOK(t, closeParent(owner))
	parent, _ = p.Ticket(parent.ID)
	if !parent.ClosureValid || parent.State != x.AfterAcceptance || parent.ClosureID != request.ID {
		t.Fatal(parent)
	}
	other, err := p.AddTicket(Ticket{ID: "other", Title: "Other"})
	requireOK(t, err)
	requireOK(t, p.SaveClassification(Classification{ID: "new", Title: "New"}, 0))
	for _, change := range []struct {
		parent, node string
		archive      bool
	}{{parent: other.ID}, {node: "new"}, {archive: true}} {
		err := p.UpdateTicket(parent.ID, parent.Version, parent.Title, parent.Description, change.parent, change.node, parent.DependsOn, change.archive)
		if !errors.Is(err, ErrCapability) {
			t.Fatalf("structural edit of accepted scope: %v", err)
		}
	}
	consumer, err := p.AddTicket(Ticket{ID: "consumer", Title: "Consumer", DependsOn: []string{parent.ID}})
	requireOK(t, err)
	dep := currentWork(consumer, "rules")
	dep.Ticket.Definition.DependsOnIDs = consumer.DependsOn
	dep.Dependencies = []executioncontext.Dependency{{TicketID: parent.ID, ClosureID: &request.ID, Summary: request.Summary}}
	consumer, err = p.Claim(ticketMatch(consumer), "two", capture(t, p, dep), dep)
	requireOK(t, err)
	dep.Ticket.SessionID = &consumer.PrimarySessionID
	dep.Ticket.AssignmentEpoch = consumer.AssignmentEpoch
	report := checkedWorkspace(executioncontext.Workspace{Host: "host", Label: "consumer"})
	report.Dependencies = []DependencyCheck{{TicketID: parent.ID, CompletionID: request.ID, Included: true, Evidence: "reviewed"}}
	start := func() error {
		_, err := p.Start(ticketMatch(consumer), Actor{SessionID: "two"}, "consume", capture(t, p, dep), dep, report, request.At)
		return err
	}
	if err := start(); !errors.Is(err, ErrDependencyNotDone) {
		t.Fatalf("closure interpreted as leaf: %v", err)
	}
	report.Dependencies[0].CompletionID = ""
	report.Dependencies[0].ClosureID = request.ID
	requireOK(t, start())
	child, _ = p.Ticket(child.ID)
	rejection := DeliveryInput{ID: "reject", Dimension: Review, State: "rejected", CompletionID: done.ID, Evidence: "missing test", At: request.At}
	if err := p.ConfirmDelivery(ticketMatch(child), owner, rejection, ctx); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	rejection.Reason = x.Rejection
	requireOK(t, p.ConfirmDelivery(ticketMatch(child), owner, rejection, ctx))
	parent, _ = p.Ticket(parent.ID)
	child, _ = p.Ticket(child.ID)
	if parent.State != x.AfterRejection.Core || parent.ClosureValid != x.ValidAfterRejection || child.State != x.ChildAfterRejection {
		t.Fatal(parent, child)
	}
	if _, err := p.CaptureContext(dep, request.At); !errors.Is(err, ErrDependencyNotDone) {
		t.Fatalf("invalidated closure accepted: %v", err)
	}
	found := false
	for _, event := range p.History() {
		if event.Action == "parent.invalidated" && event.ObjectID == parent.ID && event.BeforeState == Done && event.State == InProgress && strings.Contains(event.Reason, rejection.Reason) {
			found = true
		}
	}
	if !found {
		t.Error("missing invalidation cause")
	}
	prior, err := p.Closure(parent.ID, request.ID)
	requireOK(t, err)
	if prior.Valid != x.ValidAfterRejection || prior.Signature != preview.Signature || prior.OwnerID != "owner" {
		t.Fatal(prior)
	}
	v, err := p.Delivery(child.ID, done.ID, nil)
	requireOK(t, err)
	if v.Current || v.Review.State != "rejected" {
		t.Fatal(v)
	}
}

func TestParentProgressRequiresStartAndEffectiveChildren(t *testing.T) {
	p := workProject(t, General)
	root, err := p.AddTicket(Ticket{ID: "root", Title: "Root"})
	requireOK(t, err)
	parent, err := p.AddTicket(Ticket{ID: "parent", Title: "Parent", ParentID: root.ID})
	requireOK(t, err)
	leaf, err := p.AddTicket(Ticket{ID: "leaf", Title: "Leaf", ParentID: parent.ID})
	requireOK(t, err)
	ctx := currentWork(leaf, "rules")
	ctx.Ancestors = []executioncontext.Ancestor{{TicketID: root.ID, TaskVersion: 1}, {TicketID: parent.ID, TaskVersion: 1}}
	leaf, err = p.Claim(ticketMatch(leaf), "one", capture(t, p, ctx), ctx)
	requireOK(t, err)
	check := func(state State) {
		t.Helper()
		for _, id := range []string{root.ID, parent.ID} {
			card, err := p.Ticket(id)
			requireOK(t, err)
			if card.State != state {
				t.Fatalf("%s is %s, expected %s", id, card.State, state)
			}
		}
	}
	check(Todo)
	ctx.Ticket.SessionID = &leaf.PrimarySessionID
	ctx.Ticket.AssignmentEpoch = leaf.AssignmentEpoch
	actor := Actor{SessionID: "one"}
	run, err := p.Start(ticketMatch(leaf), actor, "run", capture(t, p, ctx), ctx, checkedWorkspace(executioncontext.Workspace{Host: "h", Label: "w"}), testTime)
	requireOK(t, err)
	check(InProgress)
	requireOK(t, p.Stop(runMatch(t, p, run), actor, "stopped", true, testTime))
	check(InProgress)
	leaf, err = p.Ticket(leaf.ID)
	requireOK(t, err)
	requireOK(t, p.Transition(leaf.ID, leaf.Version, Cancel, "cancelled", ""))
	check(InProgress)
	preview, err := p.PreviewClosure(parent.ID, nil)
	requireOK(t, err)
	if preview.AwaitingOwner || preview.Eligible {
		t.Fatal("empty scope appears complete")
	}
}

type parentCheck func() error

func (check parentCheck) RequireParentIntegration(_, _, _ string, _ DeliveryTarget) error {
	return check()
}

func TestMergedParentChecksEvidenceAndRevalidatesAfterCallback(t *testing.T) {
	p := workProject(t, Code)
	parent, err := p.AddTicket(Ticket{ID: "phase", Title: "Phase"})
	requireOK(t, err)
	child, err := p.AddTicket(Ticket{ID: "work", Title: "Work", Kind: General, ParentID: parent.ID})
	requireOK(t, err)
	ctx := currentWork(child, "rules")
	ctx.Ancestors = []executioncontext.Ancestor{{TicketID: parent.ID, TaskVersion: 1}}
	run, ctx := startWork(t, p, child, ctx, "one")
	done, err := p.Complete(runMatch(t, p, run), Actor{SessionID: "one"}, submissionFor(run), ctx, nil)
	requireOK(t, err)
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	pc := currentWork(parent, "rules")
	contexts := map[string]executioncontext.Content{parent.ID: pc, child.ID: ctx}
	preview, err := p.PreviewClosure(parent.ID, contexts)
	requireOK(t, err)
	in := ClosureInput{ID: "close", SnapshotID: capture(t, p, pc), Signature: preview.Signature, Summary: "approved", Acceptance: done.Acceptance, At: done.SubmittedAt}
	actor := Actor{OwnerID: "owner"}
	closeWith := func(g ParentIntegration) error {
		_, err := p.CloseParent(ticketMatch(parent), actor, in, contexts, g)
		return err
	}
	if err := closeWith(nil); !errors.Is(err, ErrMergeConfirmationRequired) {
		t.Fatal(err)
	}
	err = closeWith(parentCheck(func() error {
		card, err := p.Ticket(child.ID)
		requireOK(t, err)
		return p.Transition(child.ID, card.Version, Reopen, "new work", "")
	}))
	if !errors.Is(err, ErrVersion) {
		t.Fatalf("stale acceptance: %v", err)
	}
	if _, err := p.Closure(parent.ID, in.ID); !errors.Is(err, ErrNotFound) {
		t.Fatal("partial closure stored")
	}
}

func TestIntegrationConfirmationRequiresPinnedTarget(t *testing.T) {
	for _, completed := range []bool{false, true} {
		p := workProject(t, Code)
		ticket, err := p.AddTicket(Ticket{ID: "code", Title: "Code"})
		requireOK(t, err)
		run, current := startWork(t, p, ticket, currentWork(ticket, "rules"), "one")
		input := codeSubmission(run)
		decision := DeliveryInput{ID: "decision", ExecutionID: run.Binding.ID, Commit: input.Result.ResultCommit, Dimension: Integration, State: "confirmed_merged", Evidence: "inspection", At: input.SubmittedAt}
		if completed {
			done, err := p.Complete(runMatch(t, p, run), Actor{SessionID: "one"}, input, current, &testResultEvidence{})
			requireOK(t, err)
			decision.CompletionID, decision.ExecutionID = done.ID, ""
		}
		card, err := p.Ticket(ticket.ID)
		requireOK(t, err)
		for _, change := range []string{"branch", "revision", "rules"} {
			changed := current
			repo := *current.Repository
			changed.Repository = &repo
			switch change {
			case "branch":
				repo.IntegrationBranch = "release"
			case "revision":
				repo.ConfigurationRevision++
			case "rules":
				changed.Instruction.Revision++
			}
			decision.SnapshotID = capture(t, p, changed)
			err = p.ConfirmDelivery(ticketMatch(card), Actor{OwnerID: "owner"}, decision, changed)
			if !errors.Is(err, executioncontext.ErrTargetChanged) && !errors.Is(err, executioncontext.ErrStale) {
				t.Fatalf("completed=%t with new %s: %v", completed, change, err)
			}
		}
		decision.SnapshotID = run.AcknowledgedSnapshotID
		requireOK(t, p.ConfirmDelivery(ticketMatch(card), Actor{OwnerID: "owner"}, decision, current))
		if !completed {
			continue
		}
		card, err = p.Ticket(ticket.ID)
		requireOK(t, err)
		next := *current.Repository
		next.IntegrationBranch = "release"
		next.ConfigurationRevision++
		current.Repository = &next
		decision.ID, decision.SnapshotID = "manual", ""
		decision.OwnerTarget = deliveryTarget(&next)
		decision.OwnerTarget.Revision--
		if err := p.ConfirmDelivery(ticketMatch(card), Actor{OwnerID: "owner"}, decision, current); !errors.Is(err, executioncontext.ErrStale) {
			t.Fatalf("stale explicit target: %v", err)
		}
		decision.OwnerTarget = deliveryTarget(&next)
		requireOK(t, p.ConfirmDelivery(ticketMatch(card), Actor{OwnerID: "owner"}, decision, current))
		v, err := p.Delivery(ticket.ID, input.ID, &next)
		requireOK(t, err)
		if v.Integration.Source != "owner_confirmed" || v.Integration.ID != "manual" {
			t.Fatalf("unexpected source: %+v", v.Integration)
		}
	}
}

func TestRevocationBlocksMergedParent(t *testing.T) {
	p := workProject(t, Code)
	parent, err := p.AddTicket(Ticket{ID: "phase", Title: "Phase", Kind: General, CompletionGate: Merged})
	requireOK(t, err)
	child, err := p.AddTicket(Ticket{ID: "child", Title: "Child", ParentID: parent.ID})
	requireOK(t, err)
	ctx := currentWork(child, "rules")
	ctx.Ancestors = []executioncontext.Ancestor{{TicketID: parent.ID, TaskVersion: parent.TaskVersion}}
	run, ctx := startWork(t, p, child, ctx, "one")
	agent := Actor{SessionID: "one"}
	done, err := p.Complete(runMatch(t, p, run), agent, codeSubmission(run), ctx, &testResultEvidence{})
	requireOK(t, err)
	preview := func() ClosurePreview {
		v, err := p.PreviewClosure(parent.ID, map[string]executioncontext.Content{child.ID: ctx})
		requireOK(t, err)
		return v
	}
	if !preview().Eligible {
		t.Fatal("verified merge did not qualify")
	}
	child, err = p.Ticket(child.ID)
	requireOK(t, err)
	revocation := DeliveryInput{ID: "revoke", CompletionID: done.ID, SnapshotID: done.SnapshotID, Dimension: Integration, State: "revoked", Reason: "invalid receipt", Evidence: "check", At: done.SubmittedAt}
	requireOK(t, p.ConfirmDelivery(ticketMatch(child), Actor{OwnerID: "owner"}, revocation, ctx))
	for _, want := range []string{"unknown", "reported_merged"} {
		if want == "reported_merged" {
			requireOK(t, p.ReportDelivery(agent, DeliveryInput{ID: "report", ExecutionID: run.Binding.ID, Commit: done.Result.ResultCommit, Dimension: Integration, State: want, Evidence: "reported", At: done.SubmittedAt}))
		}
		v, err := p.Delivery(child.ID, done.ID, ctx.Repository)
		requireOK(t, err)
		if v.Integration.State != want || preview().Eligible {
			t.Fatalf("revoked verification survived: %+v", v.Integration)
		}
	}
	child, err = p.Ticket(child.ID)
	requireOK(t, err)
	revocation.ID, revocation.State, revocation.Reason = "manual", "confirmed_merged", ""
	requireOK(t, p.ConfirmDelivery(ticketMatch(child), Actor{OwnerID: "owner"}, revocation, ctx))
	v, err := p.Delivery(child.ID, done.ID, ctx.Repository)
	requireOK(t, err)
	if v.Integration.Source != "owner_confirmed" || preview().Eligible {
		t.Fatal("manual confirmation revived revoked Git verification")
	}
}

func codeSubmission(run Execution) Submission {
	input := submissionFor(run)
	input.ReviewRequested = true
	input.Result.RepositoryID = run.Workspace.RepositoryID
	input.Result.BaseCommit = run.Workspace.BaseCommit
	input.Result.ResultCommit = strings.Repeat("b", 40)
	input.Result.ChangedPaths = []string{"file.go"}
	input.Result.Tests = []TestResult{{Command: "go test", Evidence: "ok", Status: Passed, ObservedAt: testTime}}
	return input
}

func TestChildStartPreservesParentBlock(t *testing.T) {
	p := workProject(t, General)
	parent, err := p.AddTicket(Ticket{ID: "parent", Title: "Parent"})
	requireOK(t, err)
	child, err := p.AddTicket(Ticket{ID: "child", Title: "Work", ParentID: parent.ID})
	requireOK(t, err)
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	requireOK(t, p.Transition(parent.ID, parent.Version, BlockBeforeStart, "waiting", "approval"))
	ctx := currentWork(child, "rules")
	ctx.Ancestors = []executioncontext.Ancestor{{TicketID: parent.ID, TaskVersion: parent.TaskVersion}}
	run, ctx := startWork(t, p, child, ctx, "one")
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	if parent.State != Blocked || parent.Column != ProgressColumn {
		t.Fatal("parent block lost", parent)
	}
	_, err = p.Complete(runMatch(t, p, run), Actor{SessionID: "one"}, submissionFor(run), ctx, nil)
	requireOK(t, err)
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	requireOK(t, p.Transition(parent.ID, parent.Version, UnblockBeforeStart, "approved", ""))
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	if parent.State != InProgress || parent.Column != ProgressColumn {
		t.Fatal(parent)
	}
}

func TestArchivedClassificationPreservesAcceptedDependency(t *testing.T) {
	p := workProject(t, General)
	requireOK(t, p.SaveClassification(Classification{ID: "group", Title: "Group"}, 0))
	dep, err := p.AddTicket(Ticket{ID: "dep", Title: "Dependency", ClassificationID: "group"})
	requireOK(t, err)
	run, ctx := startWork(t, p, dep, currentWork(dep, "rules"), "one")
	done, err := p.Complete(runMatch(t, p, run), Actor{SessionID: "one"}, submissionFor(run), ctx, nil)
	requireOK(t, err)
	group, err := p.Classification("group")
	requireOK(t, err)
	group.Archived = true
	requireOK(t, p.SaveClassification(group, group.Version))
	task, err := p.AddTicket(Ticket{ID: "work", Title: "Consumer", DependsOn: []string{dep.ID}})
	requireOK(t, err)
	current := currentWork(task, "rules")
	current.Ticket.Definition.DependsOnIDs = task.DependsOn
	current.Dependencies = []executioncontext.Dependency{{TicketID: dep.ID, CompletionID: &done.ID, Summary: done.Summary}}
	_, err = p.CaptureContext(current, testTime)
	requireOK(t, err)
}

func TestClosureRechecksScopeAndBindsCurrentReview(t *testing.T) {
	p := workProject(t, General)
	parent, err := p.AddTicket(Ticket{ID: "phase", Title: "Phase"})
	requireOK(t, err)
	child, err := p.AddTicket(Ticket{ID: "work", Title: "Work", ParentID: parent.ID})
	requireOK(t, err)
	ctx := currentWork(child, "old")
	ctx.Ancestors = []executioncontext.Ancestor{{TicketID: parent.ID, TaskVersion: parent.TaskVersion}}
	run, ctx := startWork(t, p, child, ctx, "one")
	done, err := p.Complete(runMatch(t, p, run), Actor{SessionID: "one"}, submissionFor(run), ctx, nil)
	requireOK(t, err)
	parent, err = p.Ticket(parent.ID)
	requireOK(t, err)
	pc := currentWork(parent, "new")
	contexts := map[string]executioncontext.Content{parent.ID: pc, child.ID: ctx}
	preview := func() ClosurePreview { v, e := p.PreviewClosure(parent.ID, contexts); requireOK(t, e); return v }
	before := preview()
	ctx.Instruction = pc.Instruction
	ctx.Instruction.Revision++
	ctx.Repository = currentWork(Ticket{Kind: Code}, "rules").Repository
	contexts[child.ID] = ctx
	after := preview()
	if !after.Eligible || !after.AwaitingOwner || after.Signature == before.Signature {
		t.Fatal(after)
	}
	if p.work.contexts.RequireCurrent(ctx, done.SnapshotID) == nil {
		t.Fatal("execution freshness relaxed")
	}
	req := ClosureInput{ID: "approval", SnapshotID: capture(t, p, pc), Signature: before.Signature, Summary: "accepted", Acceptance: done.Acceptance, At: testTime.Add(time.Hour)}
	owner := Actor{OwnerID: "owner"}
	if _, err = p.CloseParent(ticketMatch(parent), owner, req, contexts, nil); !errors.Is(err, ErrClosureStale) {
		t.Fatal(err)
	}
	changed := ctx
	changed.Ticket.Definition.Description = "new scope"
	contexts[child.ID] = changed
	if v := preview(); v.Eligible || len(v.Diagnostics) != 1 || v.Diagnostics[0].State != Done || v.Diagnostics[0].Key != child.Key {
		t.Fatal(v)
	}
	contexts[child.ID] = ctx
	req.Signature = after.Signature
	_, err = p.CloseParent(ticketMatch(parent), owner, req, contexts, nil)
	requireOK(t, err)
	c, err := p.Closure(parent.ID, req.ID)
	requireOK(t, err)
	if !c.Valid {
		t.Fatal(c)
	}
}

func TestClosureReportsEachUnfinishedDescendant(t *testing.T) {
	p := workProject(t, General)
	for _, x := range []Ticket{{ID: "root", Title: "Root"}, {ID: "branch", Title: "Branch", ParentID: "root"}, {ID: "leaf", Title: "Leaf", ParentID: "branch"}, {ID: "sibling", Title: "Sibling", ParentID: "root"}} {
		_, err := p.AddTicket(x)
		requireOK(t, err)
	}
	v, err := p.PreviewClosure("root", nil)
	requireOK(t, err)
	if v.AwaitingOwner || v.Eligible || len(v.Diagnostics) != 3 {
		t.Fatal(v)
	}
	for _, d := range v.Diagnostics {
		if d.Key == "" || d.Action == "" || d.Explanation == "" || (d.Reason != reasonDependencyNotDone && d.Reason != reasonChildClosureRequired) {
			t.Fatal(d)
		}
	}
}

func TestRelaxedParentGatePreservesChildPolicy(t *testing.T) {
	for _, gate := range []CompletionGate{WorkCompleted, Merged} {
		p := workProject(t, Code)
		parent, err := p.AddTicket(Ticket{ID: "phase", Title: "Phase", Kind: General, CompletionGate: Merged})
		requireOK(t, err)
		child, err := p.AddTicket(Ticket{ID: "work", Title: "Work", ParentID: parent.ID, CompletionGate: gate})
		requireOK(t, err)
		ctx := currentWork(child, "rules")
		ctx.Ancestors = []executioncontext.Ancestor{{TicketID: parent.ID, TaskVersion: parent.TaskVersion}}
		run, ctx := startWork(t, p, child, ctx, "one")
		done, err := p.Complete(runMatch(t, p, run), Actor{SessionID: "one"}, codeSubmission(run), ctx, &testResultEvidence{})
		requireOK(t, err)
		parent, err = p.Ticket(parent.ID)
		requireOK(t, err)
		preview := func() ClosurePreview {
			v, e := p.PreviewClosure(parent.ID, map[string]executioncontext.Content{child.ID: ctx})
			requireOK(t, e)
			return v
		}
		before := preview()
		if before.Eligible != (gate == Merged) {
			t.Fatal(before)
		}
		if _, err = p.RemoveParentMergeRequirement(ticketMatch(parent), Actor{SessionID: "one"}, "no deployment"); !errors.Is(err, ErrForbidden) {
			t.Fatal(err)
		}
		if _, err = p.RemoveParentMergeRequirement(ticketMatch(parent), Actor{OwnerID: " "}, "local"); !errors.Is(err, ErrForbidden) {
			t.Fatal("blank owner accepted", err)
		}
		owner := Actor{OwnerID: "owner"}
		next, err := p.RemoveParentMergeRequirement(ticketMatch(parent), owner, "local work accepted")
		requireOK(t, err)
		if after := preview(); !after.Eligible || before.Signature == after.Signature || next.State != InProgress {
			t.Fatal(after)
		}
		if gate == Merged {
			child, err = p.Ticket(child.ID)
			requireOK(t, err)
			requireOK(t, p.ConfirmDelivery(ticketMatch(child), owner, DeliveryInput{ID: "revoke", CompletionID: done.ID, SnapshotID: done.SnapshotID, Dimension: Integration, State: "revoked", Reason: "invalid proof", Evidence: "check", At: done.SubmittedAt}, ctx))
			if preview().Eligible {
				t.Fatal("revocation ignored")
			}
		}
	}
}

func TestClosureReasons(t *testing.T) {
	raw, err := os.ReadFile("../../../api/compat/closure-reasons.json")
	requireOK(t, err)
	var codes []ClosureReason
	requireOK(t, json.Unmarshal(raw, &codes))
	if len(codes) != len(closureMessages) {
		t.Fatal(codes)
	}
	for _, code := range codes {
		m := closureMessages[code]
		if m[0] == "" || m[1] == "" {
			t.Fatal(code)
		}
	}
	for err, want := range map[error]ClosureReason{executioncontext.ErrNotFound: reasonResultMissing, executioncontext.ErrChecksum: reasonChecksumMismatch, executioncontext.ErrTooLarge: reasonContextTooLarge, errors.New("private"): reasonValidationFailed} {
		if got := closureReason(err); got != want {
			t.Fatal(got)
		}
	}
}
