package postgres

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func testOutbox(t *testing.T, ctx context.Context, pool *pgxpool.Pool, w, p, owner uuid.UUID) {
	t.Helper()
	q := New(pool)
	read := func() Project {
		project, err := q.GetProject(ctx, GetProjectParams{WorkspaceID: w, ID: p})
		check(t, err)
		return project
	}
	lookup := func(key string) (OutboxJob, error) {
		return q.GetJob(ctx, GetJobParams{WorkspaceID: w, ProjectID: p, Topic: "reminder", DeliveryKey: key})
	}
	state := func(key, want string) {
		job, err := lookup(key)
		check(t, err)
		if job.State != want {
			t.Fatalf("%s: got %s want %s", key, job.State, want)
		}
	}
	expire := func(job OutboxJob) {
		_, err := pool.Exec(ctx, "UPDATE outbox_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", job.ID)
		check(t, err)
	}
	cmd := Command{WorkspaceID: w, ProjectID: p, ActorID: owner, Key: uuid.New(), Operation: "PATCH /projects/" + p.String(), Payload: []byte(`{"name":"saved","n":1}`)}
	message := Message{Topic: "reminder", DeliveryKey: "occurrence/rule/channel", Payload: []byte(`{"notify":true}`), ProviderIdempotent: true, MaxAttempts: 3}
	initial := read()
	var calls atomic.Int32
	apply := func(ctx context.Context, tx *Queries) (Reply, []Message, error) {
		calls.Add(1)
		_, err := tx.RenameProject(ctx, RenameProjectParams{WorkspaceID: w, ID: p, RowVersion: initial.RowVersion, Name: "saved"})
		return Reply{Status: 200, Body: []byte("original"), ETag: "etag"}, []Message{message}, err
	}
	// A failed second enqueue must not commit the first job, rename or replay record.
	_, _, err := ExecuteOnce(ctx, pool, cmd, func(ctx context.Context, tx *Queries) (Reply, []Message, error) {
		r, jobs, err := apply(ctx, tx)
		return r, append(jobs, message), err
	})
	expectState(t, err, "23505")
	if read().RowVersion != initial.RowVersion {
		t.Fatal("failed command changed the project")
	}
	if _, err := lookup(message.DeliveryKey); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("rolled back job visible", err)
	}
	calls.Store(0)
	type result struct {
		reply  Reply
		replay bool
		err    error
	}
	results := make(chan result, 8)
	start := make(chan struct{})
	for i := range cap(results) {
		request := cmd
		if i%2 == 1 {
			request.Payload = []byte(`{ "n": 1.0, "name":"saved" }`)
		}
		go func() {
			<-start
			r, replay, err := ExecuteOnce(ctx, pool, request, apply)
			results <- result{r, replay, err}
		}()
	}
	close(start)
	fresh := 0
	for range cap(results) {
		r := <-results
		check(t, r.err)
		if !r.replay {
			fresh++
		}
		if r.reply.Status != 200 || string(r.reply.Body) != "original" || r.reply.ETag != "etag" {
			t.Fatal(r)
		}
	}
	if calls.Load() != 1 || fresh != 1 || read().RowVersion != initial.RowVersion+1 {
		t.Fatal("not exactly one logical mutation")
	}
	changed := cmd
	changed.Payload = []byte(`{"name":"different"}`)
	_, _, err = ExecuteOnce(ctx, pool, changed, apply)
	if !errors.Is(err, ErrKeyReused) || calls.Load() != 1 {
		t.Fatal("accepted changed payload", err)
	}
	// Scope by actor and native session even when operation, key and body match.
	agent := uuid.New()
	_, err = q.CreateActor(ctx, CreateActorParams{WorkspaceID: w, ID: agent, Role: "agent"})
	check(t, err)
	for range 2 {
		session := uuid.New()
		_, err = q.RegisterSession(ctx, RegisterSessionParams{WorkspaceID: w, ProjectID: p, ID: session, ActorID: agent, DeviceID: uuid.New(), ProfileID: uuid.New(), NativeID: "scope"})
		check(t, err)
		request := cmd
		request.ActorID = agent
		request.SessionID = &session
		response, replay, err := ExecuteOnce(ctx, pool, request, func(context.Context, *Queries) (Reply, []Message, error) {
			return Reply{Status: 204}, nil, nil
		})
		check(t, err)
		if replay || response.Status != 204 {
			t.Fatal("cross-session replay")
		}
	}
	// Recreate the application pool, with no inherited in-process job or replay state.
	restarted, err := pgxpool.NewWithConfig(ctx, pool.Config())
	check(t, err)
	defer restarted.Close()
	reply, replay, err := ExecuteOnce(ctx, restarted, cmd, apply)
	check(t, err)
	if !replay || string(reply.Body) != "original" || calls.Load() != 1 {
		t.Fatal("missing durable replay")
	}
	type attempt struct {
		job OutboxJob
		err error
	}
	attempts := make(chan attempt, 8)
	for range cap(attempts) {
		go func() { job, err := Lease(ctx, restarted, w, p, time.Minute); attempts <- attempt{job, err} }()
	}
	var first OutboxJob
	winners := 0
	for range cap(attempts) {
		a := <-attempts
		if a.err == nil {
			first = a.job
			winners++
		} else if !errors.Is(a.err, pgx.ErrNoRows) {
			t.Fatal(a.err)
		}
	}
	if winners != 1 || first.Attempts != 1 || !first.LeaseToken.Valid {
		t.Fatal("claim winners", winners, first)
	}
	forged := first
	forged.Version++
	if _, err := Finish(ctx, pool, forged, Delivered, 0); !errors.Is(err, ErrLostLease) {
		t.Fatal("stale version", err)
	}
	forged = first
	forged.LeaseToken.Bytes = uuid.New()
	if _, err := Finish(ctx, pool, forged, Delivered, 0); !errors.Is(err, ErrLostLease) {
		t.Fatal("wrong token", err)
	}
	expire(first)
	if _, err := Finish(ctx, pool, first, Delivered, 0); !errors.Is(err, ErrLostLease) {
		t.Fatal("expired ack", err)
	}
	second, err := Lease(ctx, pool, w, p, time.Minute)
	check(t, err)
	if second.ID != first.ID || second.LeaseToken == first.LeaseToken || second.Attempts != 2 {
		t.Fatal("wrong recovery", second)
	}
	if _, err := Finish(ctx, pool, first, Delivered, 0); !errors.Is(err, ErrLostLease) {
		t.Fatal("stale ack", err)
	}
	_, err = Finish(ctx, pool, second, Unknown, 0)
	check(t, err)
	third, err := Lease(ctx, pool, w, p, time.Minute)
	check(t, err)
	if third.DeliveryKey != first.DeliveryKey {
		t.Fatal("changed provider key")
	}
	_, err = Finish(ctx, pool, third, Delivered, 0)
	check(t, err)
	state(message.DeliveryKey, "delivered")
	enqueue := func(key string, max int32, deadline time.Time) {
		c := cmd
		c.Key = uuid.New()
		m := message
		m.DeliveryKey = key
		m.ProviderIdempotent = false
		m.MaxAttempts = max
		m.Deadline = deadline
		_, _, err := ExecuteOnce(ctx, pool, c, func(context.Context, *Queries) (Reply, []Message, error) {
			return Reply{Status: 204}, []Message{m}, nil
		})
		check(t, err)
	}
	enqueue("ambiguous", 2, time.Time{})
	job, err := Lease(ctx, pool, w, p, time.Minute)
	check(t, err)
	_, err = Finish(ctx, pool, job, Unknown, 0)
	check(t, err)
	state("ambiguous", "unknown")
	enqueue("lost", 2, time.Time{})
	job, err = Lease(ctx, pool, w, p, time.Minute)
	check(t, err)
	expire(job)
	enqueue("late", 2, time.Unix(1, 0))
	if _, err := Lease(ctx, pool, w, p, time.Minute); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("unsafe or late redelivery", err)
	}
	state("lost", "unknown")
	state("late", "missed")
	enqueue("bounded", 2, time.Time{})
	for range 2 {
		job, err = Lease(ctx, pool, w, p, time.Minute)
		check(t, err)
		_, err = Finish(ctx, pool, job, RetryableFailure, 0)
		check(t, err)
	}
	state("bounded", "dead")
	enqueue("permanent", 3, time.Time{})
	job, err = Lease(ctx, pool, w, p, time.Minute)
	check(t, err)
	_, err = Finish(ctx, pool, job, PermanentFailure, 0)
	check(t, err)
	state("permanent", "dead")
	enqueue("wait", 3, time.Time{})
	job, err = Lease(ctx, pool, w, p, time.Minute)
	check(t, err)
	_, err = Finish(ctx, pool, job, RetryableFailure, time.Hour)
	check(t, err)
	state("wait", "pending")
	if _, err := Lease(ctx, pool, w, p, time.Minute); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("reclaimed terminal or delayed job", err)
	}
}

func TestRequestDigestStrictJSON(t *testing.T) {
	for _, raw := range []string{
		`{"x":1,"x":2}`, `[{"x":1,"\u0078":2}]`, `"\ud800"`, `"\udfff"`,
	} {
		if _, err := requestDigest([]byte(raw)); !errors.Is(err, ErrInvalidCommand) {
			t.Errorf("accepted ambiguous request %s: %v", raw, err)
		}
	}
	for _, raw := range []string{`"\ufffd"`, `"\ud83d\ude00"`, `{"x":2}`} {
		if _, err := requestDigest([]byte(raw)); err != nil {
			t.Errorf("valid request %s: %v", raw, err)
		}
	}
}
