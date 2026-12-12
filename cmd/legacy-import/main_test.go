package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/zxy920319/witchup/internal/adapters/legacy"
	"github.com/zxy920319/witchup/internal/core/recovery"
	"github.com/zxy920319/witchup/migrations"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func fixture(t *testing.T) []byte {
	t.Helper()
	path := filepath.Join(t.TempDir(), "source.sqlite")
	cmd := exec.Command("node", "fixture.mjs", path)
	cmd.Stderr = os.Stderr
	must(t, cmd.Run())
	before, err := os.ReadFile(path)
	must(t, err)
	export := exec.Command("node", "export.mjs", path)
	export.Stderr = os.Stderr
	raw, err := export.Output()
	must(t, err)
	after, err := os.ReadFile(path)
	must(t, err)
	if !bytes.Equal(before, after) {
		t.Fatal("source changed")
	}
	root, err := filepath.Abs("../..")
	must(t, err)
	bridge := legacy.Bridge{Checkout: root}
	transfer := recovery.Transfer{Graph: legacy.MigrationBridge{Bridge: bridge}, Decode: bridge.Decode}
	data, _, err := transfer.ValidateMigration(raw)
	must(t, err)
	if bytes.Contains(data, []byte("automatic_binding_key")) || bytes.Contains(data, []byte("native_cwd")) {
		t.Fatal("live session metadata exported")
	}
	corrupt := bytes.Replace(raw, []byte("Source child"), []byte("edited child"), 1)
	if _, _, err := transfer.ValidateMigration(corrupt); err == nil {
		t.Fatal("changed content accepted")
	}
	// Even if an external producer bypasses the exporter, the import bridge
	// rejects credential text in an otherwise schema-compatible field.
	contaminated := bytes.Replace(raw, []byte("Source child"), []byte("acs_"+strings.Repeat("a", 64)), 1)
	if err := bridge.Validate(contaminated); err != nil {
		t.Fatal("expected valid legacy graph", err)
	}
	if err := transfer.Graph.Validate(contaminated); err != recovery.ErrInvalid {
		t.Fatal("migration credential guard failed")
	}
	for _, mode := range []string{"parent", "blob", "credential"} {
		cmd := exec.Command("node", "export.mjs", path+"."+mode)
		var report bytes.Buffer
		cmd.Stderr = &report
		out, err := cmd.Output()
		if mode == "credential" && (!strings.Contains(report.String(), "Credential material rejected") || strings.Contains(report.String(), "acb_")) {
			t.Fatal("expected redacted credential report")
		}
		if err == nil || len(out) > 0 || report.Len() == 0 || mode == "parent" && !strings.Contains(report.String(), "parent_ticket_id") {
			t.Fatalf("%s: %s", mode, report.String())
		}
	}
	var full bundle
	must(t, json.Unmarshal(data, &full))
	for _, project := range full.Payload["projects"] {
		var source struct{ ID string }
		must(t, json.Unmarshal(project, &source))
		cmd := exec.Command("node", "export.mjs", path, "--project", source.ID)
		cmd.Stderr = os.Stderr
		scoped, err := cmd.Output()
		must(t, err)
		checked, _, err := transfer.ValidateMigration(scoped)
		must(t, err)
		var subset bundle
		must(t, json.Unmarshal(checked, &subset))
		if len(subset.Payload["projects"]) != 1 || !bytes.Equal(project, subset.Payload["projects"][0]) {
			t.Fatal("incorrect project")
		}
		for _, ticket := range subset.Payload["tickets"] {
			var row struct {
				Project string `json:"project_id"`
			}
			must(t, json.Unmarshal(ticket, &row))
			if row.Project != source.ID {
				t.Fatal("unrelated ticket")
			}
		}
	}
	if out, err := exec.Command("node", "export.mjs", path, "--project", uuid.NewString()).Output(); err == nil || len(out) > 0 {
		t.Fatal("unknown project fell back to full export")
	}
	return data
}

func TestExport(t *testing.T) {
	if os.Getenv("WITCHUP_TEST_EXPORT") == "" {
		t.Skip("requires locked Node dependencies")
	}
	fixture(t)
}

func TestImport(t *testing.T) {
	url := os.Getenv("WITCHUP_TEST_POSTGRES")
	if url == "" {
		t.Skip("requires disposable PostgreSQL")
	}
	var data []byte
	if path := os.Getenv("WITCHUP_TEST_BUNDLE"); path != "" {
		raw, err := os.ReadFile(path)
		must(t, err)
		data = raw
	} else if os.Getenv("WITCHUP_TEST_EXPORT") != "" {
		data = fixture(t)
	} else {
		t.Skip("requires export fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	cfg, err := pgxpool.ParseConfig(url)
	must(t, err)
	schema := "legacy_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	must(t, err)
	defer db.Close()
	_, err = db.Exec(ctx, "CREATE SCHEMA "+schema)
	must(t, err)
	defer func() { _, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); must(t, err) }()
	sqlDB := stdlib.OpenDBFromPool(db)
	defer sqlDB.Close()
	provider, err := migrations.Provider(sqlDB)
	must(t, err)
	_, err = provider.Up(ctx)
	must(t, err)
	var b bundle
	must(t, json.Unmarshal(data, &b))
	var meta struct{ ID, SHA256 string }
	must(t, json.Unmarshal(b.Payload["attachments"][0], &meta))
	var blob struct {
		Data string `json:"content_base64"`
	}
	must(t, json.Unmarshal(b.Payload["attachment_blobs"][0], &blob))
	expected, err := base64.StdEncoding.DecodeString(blob.Data)
	must(t, err)
	broken := bytes.ReplaceAll(data, []byte(meta.SHA256), []byte(strings.Repeat("0", 64)))
	if apply(ctx, db, broken) == nil {
		t.Fatal("corrupt attachment committed")
	}
	var count int
	must(t, db.QueryRow(ctx, "SELECT count(*) FROM workspaces").Scan(&count))
	if count != 0 {
		t.Fatal("failed import left a workspace")
	}
	must(t, apply(ctx, db, data))
	if apply(ctx, db, data) == nil {
		t.Fatal("nonempty target accepted")
	}
	var actual []byte
	must(t, db.QueryRow(ctx, "SELECT content FROM legacy_attachments WHERE id=$1 AND sha256=$2", meta.ID, meta.SHA256).Scan(&actual))
	if !bytes.Equal(actual, expected) {
		t.Fatal("attachment bytes changed")
	}
	rows, err := db.Query(ctx, "SELECT collection,ordinal,record::text,sha256 FROM legacy_records")
	must(t, err)
	defer rows.Close()
	n := 0
	for rows.Next() {
		var name, record, digest string
		var i int
		must(t, rows.Scan(&name, &i, &record, &digest))
		if record != string(b.Payload[name][i]) || hash([]byte(record)) != digest {
			t.Fatal("record changed", name, i)
		}
		n++
	}
	must(t, rows.Err())
	for _, records := range b.Payload {
		n -= len(records)
	}
	if n != 0 {
		t.Fatal("missing records")
	}
	var ok bool
	must(t, db.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM projects)=2 AND
 (SELECT count(*) FROM ticket_work)=3 AND
 (SELECT count(*) FROM documents WHERE body='')=3 AND
 (SELECT count(*) FROM legacy_records WHERE collection IN ('specs','instructions')
 AND json_typeof(record->'draft_body')='null')=3 AND
 (SELECT count(*) FROM document_revisions d JOIN actors a ON d.actor_id=a.id
 JOIN legacy_records r ON a.id::text=r.source_id
 WHERE r.collection='principals' AND r.record->>'kind'='owner' AND a.disabled AND a.role='agent')=2 AND
 (SELECT count(*) FROM projects p JOIN legacy_records r ON p.id::text=r.source_id
 WHERE r.collection='projects' AND p.row_version=(r.record->>'row_version')::bigint
 AND p.created_at=(r.record->>'created_at')::timestamptz)=2 AND
 EXISTS(SELECT FROM legacy_ticket_links l JOIN legacy_records r ON l.ticket_id::text=r.source_id
 WHERE r.collection='tickets' AND l.parent_ticket_id::text=r.record->>'parent_ticket_id') AND
 EXISTS(SELECT FROM document_revisions d JOIN legacy_records r ON d.document_id::text=r.record->>'document_id'
 WHERE r.collection='spec_revisions' AND d.revision=(r.record->>'revision')::bigint
 AND d.published_at=(r.record->>'published_at')::timestamptz AND d.body_sha256=r.record->>'sha256') AND
 NOT EXISTS(SELECT FROM collaboration_sessions) AND NOT EXISTS(SELECT FROM project_grants)
 AND NOT EXISTS(SELECT FROM outbox_jobs) AND NOT EXISTS(SELECT FROM actors WHERE role='agent' AND NOT disabled)`).Scan(&ok))
	if !ok {
		t.Fatal("projection mismatch or active authority restored")
	}
}
