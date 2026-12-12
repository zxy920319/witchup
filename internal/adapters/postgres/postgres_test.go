package postgres

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"

	"github.com/zxy920319/witchup/migrations"
)

func TestPostgres(t *testing.T) {
	url := os.Getenv("WITCHUP_TEST_POSTGRES")
	if url == "" {
		t.Skip("set WITCHUP_TEST_POSTGRES to a disposable PostgreSQL database")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal("invalid PostgreSQL test configuration")
	}
	cfg.MaxConns = 8
	schema := "wu_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	check(t, err)
	defer db.Close()
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	check(t, err)
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		_, err := db.Exec(cleanup, "DROP SCHEMA "+schema+" CASCADE")
		check(t, err)
	}()
	sqlDB := stdlib.OpenDBFromPool(db)
	defer sqlDB.Close()
	provider, err := migrations.Provider(sqlDB)
	check(t, err)
	_, err = provider.Up(ctx)
	check(t, err)
	defer func() {
		_, err := provider.DownTo(ctx, 0)
		check(t, err)
		var count int
		check(t, sqlDB.QueryRowContext(ctx, "SELECT count(*) FROM information_schema.tables WHERE table_schema=$1 AND table_name='actors'", schema).Scan(&count))
		if count != 0 {
			t.Fatal("down migration left actors")
		}
		_, err = provider.Up(ctx)
		check(t, err)
	}()
	q := New(db)
	w, other, owner, agent, pid := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	check(t, q.CreateWorkspace(ctx, w))
	check(t, q.CreateWorkspace(ctx, other))
	_, err = q.CreateActor(ctx, CreateActorParams{WorkspaceID: w, ID: owner, Role: "owner"})
	check(t, err)
	_, err = q.CreateActor(ctx, CreateActorParams{WorkspaceID: w, ID: uuid.New(), Role: "owner"})
	expectState(t, err, "23505")
	_, err = q.CreateActor(ctx, CreateActorParams{WorkspaceID: other, ID: agent, Role: "agent"})
	check(t, err)
	_, err = q.SetDisabled(ctx, SetDisabledParams{WorkspaceID: w, ID: owner, RowVersion: 1, Disabled: true})
	expectState(t, err, "23514")
	unchanged, err := q.GetActor(ctx, GetActorParams{WorkspaceID: w, ID: owner})
	check(t, err)
	if unchanged.Disabled || unchanged.RowVersion != 1 {
		t.Fatal("owner changed despite rejected disable", unchanged)
	}
	project := CreateProjectParams{WorkspaceID: w, ID: pid, ProjectKey: "TEST", Name: "Original", DefaultTicketType: "general"}
	_, err = q.CreateProject(ctx, project)
	check(t, err)
	project.ID = uuid.New()
	_, err = q.CreateProject(ctx, project)
	expectState(t, err, "23505")
	_, err = q.GetProject(ctx, GetProjectParams{WorkspaceID: other, ID: pid})
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("foreign project visible", err)
	}
	grant := GrantScopeParams{WorkspaceID: w, ActorID: agent, ProjectID: pid, Scope: "read"}
	expectState(t, q.GrantScope(ctx, grant), "23503")
	grant.ActorID = owner
	check(t, q.GrantScope(ctx, grant))
	expectState(t, q.GrantScope(ctx, grant), "23505")
	grant.Scope = "owner_only"
	expectState(t, q.GrantScope(ctx, grant), "23514")
	disabled, err := q.SetDisabled(ctx, SetDisabledParams{WorkspaceID: other, ID: agent, RowVersion: 1, Disabled: true})
	check(t, err)
	if !disabled.Disabled || disabled.RowVersion != 2 {
		t.Fatal(disabled)
	}
	_, err = q.SetDisabled(ctx, SetDisabledParams{WorkspaceID: other, ID: agent, RowVersion: 1})
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("stale identity change", err)
	}
	var group sync.WaitGroup
	results := make(chan error, 8)
	for i := range cap(results) {
		group.Go(func() {
			_, err := q.RenameProject(ctx, RenameProjectParams{WorkspaceID: w, ID: pid, RowVersion: 1, Name: fmt.Sprintf("writer-%d", i)})
			results <- err
		})
	}
	group.Wait()
	close(results)
	winners := 0
	for err := range results {
		if err == nil {
			winners++
		} else if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatal(err)
		}
	}
	saved, err := q.GetProject(ctx, GetProjectParams{WorkspaceID: w, ID: pid})
	check(t, err)
	if winners != 1 || saved.RowVersion != 2 {
		t.Fatal("lost update", winners, saved)
	}
	doc := CreateDocumentParams{WorkspaceID: w, ProjectID: pid, ID: uuid.New(), Kind: "instruction", Body: "one\r\ntwo\r"}
	_, err = q.CreateDocument(ctx, doc)
	check(t, err)
	duplicate := doc
	duplicate.ID = uuid.New()
	_, err = q.CreateDocument(ctx, duplicate)
	expectState(t, err, "23505")
	pub := PublishParams{WorkspaceID: w, ProjectID: pid, ID: doc.ID, ActorID: agent, RowVersion: 1, ChangeNote: "initial"}
	_, err = q.Publish(ctx, pub)
	expectState(t, err, "23503")
	pub.ActorID = owner
	first, err := q.Publish(ctx, pub)
	check(t, err)
	if first.Revision != 1 || first.Body != "one\ntwo\n" || first.BodySha256 != fmt.Sprintf("%x", sha256.Sum256([]byte(first.Body))) {
		t.Fatalf("revision %+v", first)
	}
	_, err = q.Publish(ctx, pub)
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("stale publication", err)
	}
	_, err = q.SaveDraft(ctx, SaveDraftParams{WorkspaceID: w, ProjectID: pid, ID: doc.ID, RowVersion: 2, Body: "next"})
	check(t, err)
	current := CurrentRevisionParams{WorkspaceID: w, ProjectID: pid, ID: doc.ID}
	got, err := q.CurrentRevision(ctx, current)
	check(t, err)
	if got.Body != first.Body {
		t.Fatal("draft leaked")
	}
	pub.RowVersion = 3
	_, err = q.Publish(ctx, pub)
	check(t, err)
	got, err = q.CurrentRevision(ctx, current)
	check(t, err)
	if got.Revision != 2 || got.Body != "next" {
		t.Fatal(got)
	}
	old, err := q.GetRevision(ctx, GetRevisionParams{WorkspaceID: w, ProjectID: pid, DocumentID: doc.ID, Revision: 1})
	check(t, err)
	if old.Body != first.Body {
		t.Fatal("lost history")
	}
	spec := doc
	spec.ID = uuid.New()
	spec.Kind = "spec"
	_, err = q.CreateDocument(ctx, spec)
	expectState(t, err, "23514")
	spec.Title = "Plan"
	_, err = q.CreateDocument(ctx, spec)
	check(t, err)
	ticket := uuid.New()
	raw := fmt.Sprintf(`{"ticket":{"id":"%s","title":"a\u0000b"}}`, ticket)
	snap := StoreSnapshotParams{WorkspaceID: w, ProjectID: pid, TicketID: ticket, ID: uuid.New(), CanonicalJson: raw, Digest: fmt.Sprintf("%x", sha256.Sum256([]byte(raw))), CreatedAt: pgtype.Timestamptz{Time: time.Now(), Valid: true}}
	check(t, q.StoreSnapshot(ctx, snap))
	originalID := snap.ID
	snap.ID = uuid.New()
	check(t, q.StoreSnapshot(ctx, snap))
	snapshot, err := q.FindSnapshot(ctx, FindSnapshotParams{WorkspaceID: w, ProjectID: pid, TicketID: ticket, Digest: snap.Digest})
	check(t, err)
	if snapshot.ID != originalID || snapshot.CanonicalJson != raw {
		t.Fatal(snapshot)
	}
	testWork(t, ctx, db, w, pid, owner, ticket, originalID)
	testOutbox(t, ctx, db, w, pid, owner)
	snap.TicketID = uuid.New()
	expectState(t, q.StoreSnapshot(ctx, snap), "23514")
	snap.TicketID = ticket
	snap.Digest = "wrong"
	expectState(t, q.StoreSnapshot(ctx, snap), "23514")
	for _, stmt := range []string{"DELETE FROM context_snapshots", "UPDATE document_revisions SET title='changed'", "DELETE FROM document_revisions", "UPDATE documents SET published=99"} {
		_, err = db.Exec(ctx, stmt)
		if strings.HasPrefix(stmt, "UPDATE documents") {
			expectState(t, err, "23503")
		} else {
			expectState(t, err, "23514")
		}
	}
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func expectState(t *testing.T, err error, state string) {
	t.Helper()
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != state {
		t.Fatalf("want SQLSTATE %s, got %v", state, err)
	}
}
