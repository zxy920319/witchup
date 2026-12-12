// Command legacy-import validates a logical export and imports into a disposable,
// already migrated PostgreSQL database. No server, worker or provider is started.
package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/zxy920319/witchup/internal/adapters/legacy"
	"github.com/zxy920319/witchup/internal/core/recovery"
)

//go:embed project.sql
var projection string

type bundle struct {
	ExportedAt time.Time `json:"exported_at"`
	Manifest   json.RawMessage
	Payload    map[string][]json.RawMessage
}

func hash(raw []byte) string { return fmt.Sprintf("%x", sha256.Sum256(raw)) }

// apply consumes only canonical bytes from ValidateMigration. Never merge with
// a populated workspace, including when two trial imports overlap.
func apply(ctx context.Context, pool *pgxpool.Pool, raw []byte) error {
	var b bundle
	if err := json.Unmarshal(raw, &b); err != nil {
		return err
	}
	var current struct{ ID string }
	if len(b.Payload["workspaces"]) == 0 || json.Unmarshal(b.Payload["workspaces"][0], &current) != nil || current.ID == "" {
		return recovery.ErrInvalid
	}
	workspace, err := uuid.Parse(current.ID)
	if err != nil {
		return err
	}
	var rows [][]any
	for name, list := range b.Payload {
		for i, record := range list {
			var key struct {
				ID           string
				ProjectID    string `json:"project_id"`
				AttachmentID string `json:"attachment_id"`
				WorkspaceID  string `json:"workspace_id"`
			}
			if err := json.Unmarshal(record, &key); err != nil {
				return err
			}
			if (name == "projects" || name == "agents") && key.WorkspaceID != current.ID {
				return recovery.ErrInvalid
			}
			id := key.ID
			switch name {
			case "instructions":
				id = key.ProjectID
			case "attachment_blobs":
				id = key.AttachmentID
			}
			rows = append(rows, []any{workspace, name, i, id, string(record), hash(record)})
		}
	}
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "LOCK TABLE workspaces IN SHARE ROW EXCLUSIVE MODE"); err != nil {
			return err
		}
		var occupied bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM workspaces)").Scan(&occupied); err != nil {
			return err
		}
		if occupied {
			return errors.New("target is not empty")
		}
		if _, err := tx.Exec(ctx, "INSERT INTO workspaces(id) VALUES ($1)", current.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO legacy_imports(workspace_id,exported_at,bundle_sha256,manifest) VALUES ($1,$2,$3,$4)", current.ID, b.ExportedAt, hash(raw), b.Manifest); err != nil {
			return err
		}
		if _, err := tx.CopyFrom(ctx, pgx.Identifier{"legacy_records"}, []string{"workspace_id", "collection", "ordinal", "source_id", "record", "sha256"}, pgx.CopyFromRows(rows)); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, projection); err != nil {
			return err
		}
		var files, revisions int
		if err := tx.QueryRow(ctx, "SELECT (SELECT count(*) FROM legacy_attachments),(SELECT count(*) FROM document_revisions)").Scan(&files, &revisions); err != nil {
			return err
		}
		if files != len(b.Payload["attachments"]) || files != len(b.Payload["attachment_blobs"]) || revisions != len(b.Payload["instruction_revisions"])+len(b.Payload["spec_revisions"]) {
			return errors.New("orphaned attachments or revisions")
		}
		return nil
	})
}

func run() error {
	root, err := os.Getwd()
	if err != nil {
		return err
	}
	bridge := legacy.Bridge{Checkout: root}
	transfer := recovery.Transfer{Graph: legacy.MigrationBridge{Bridge: bridge}, Decode: bridge.Decode}
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, recovery.MigrationLimit+1))
	if err != nil {
		return err
	}
	data, preview, err := transfer.ValidateMigration(raw)
	if err != nil {
		return errors.New("bundle validation failed (schema, limits, references, hashes or Node runtime)")
	}
	if len(os.Args) == 2 && os.Args[1] == "--apply" {
		url := os.Getenv("WITCHUP_TRIAL_POSTGRES")
		if url == "" {
			return errors.New("missing trial target")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		pool, err := pgxpool.New(ctx, url)
		if err != nil {
			return err
		}
		defer pool.Close()
		if err := apply(ctx, pool, data); err != nil {
			fmt.Fprintln(os.Stderr, "PostgreSQL import did not confirm success. Inspect the trial database before retrying.")
			return err
		}
		fmt.Print("imported ")
	} else if len(os.Args) == 1 {
		fmt.Print("validated ")
	} else {
		return errors.New("invalid arguments")
	}
	fmt.Printf("%d objects sha256=%s\n", preview.Objects, preview.Hash)
	return nil
}

func main() {
	if err := run(); err != nil {
		// Driver errors may contain source values or connection details.
		fmt.Fprintln(os.Stderr, "Legacy import failed during validation or database import. Verify the bundle, runtime and empty trial target.")
		os.Exit(1)
	}
}
