package postgres

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/zxy920319/witchup/internal/core/canonical"
)

var (
	ErrKeyReused      = errors.New("IDEMPOTENCY_KEY_REUSED")
	ErrInvalidCommand = errors.New("invalid outbox command")
	ErrLostLease      = errors.New("outbox lease lost")
)

// Command identifies a previously authorized request. Operation includes the
// method and concrete resource path. A nil session denotes an owner request.
type Command struct {
	WorkspaceID, ProjectID, ActorID, Key uuid.UUID
	SessionID                            *uuid.UUID
	Operation                            string
	Payload                              json.RawMessage
}

type Reply struct {
	Status int32
	Body   []byte
	ETag   string
}

type Message struct {
	Topic, DeliveryKey string
	Payload            json.RawMessage
	Due, Deadline      time.Time
	MaxAttempts        int32
	ProviderIdempotent bool
}

// Mutation performs database operations only. Use the supplied transaction-
// bound queries for every write. External calls belong after Lease returns.
type Mutation func(context.Context, *Queries) (Reply, []Message, error)

func requestDigest(payload []byte) ([32]byte, error) {
	if !utf8.Valid(payload) || !json.Valid(payload) {
		return [32]byte{}, ErrInvalidCommand
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return [32]byte{}, err
	}
	encoded, err := canonical.Encode(value)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(encoded), nil
}

// Hash the complete scope rather than locking on a caller-selected UUID prefix.
// Every identifier has fixed length and the variable-length path comes last.
func (s findCommandParams) lockKey() int64 {
	h := sha256.New()
	for _, id := range []uuid.UUID{s.WorkspaceID, s.ProjectID, s.ActorID, s.RequestKey} {
		h.Write(id[:])
	}
	if s.SessionID.Valid {
		h.Write([]byte{1})
		h.Write(s.SessionID.Bytes[:])
	} else {
		h.Write([]byte{0})
	}
	h.Write([]byte(s.Operation))
	return int64(binary.BigEndian.Uint64(h.Sum(nil)))
}

// ExecuteOnce returns the original response and replay flag on a matching retry.
// The caller must enforce current permissions before each call, including retries.
func ExecuteOnce(ctx context.Context, pool *pgxpool.Pool, cmd Command, apply Mutation) (Reply, bool, error) {
	if cmd.Key == uuid.Nil || strings.TrimSpace(cmd.Operation) == "" || apply == nil {
		return Reply{}, false, ErrInvalidCommand
	}
	digest, err := requestDigest(cmd.Payload)
	if err != nil {
		return Reply{}, false, err
	}
	scope := findCommandParams{
		WorkspaceID: cmd.WorkspaceID, ProjectID: cmd.ProjectID, ActorID: cmd.ActorID,
		Operation: cmd.Operation, RequestKey: cmd.Key,
	}
	if cmd.SessionID != nil {
		scope.SessionID = pgtype.UUID{Bytes: *cmd.SessionID, Valid: true}
	}
	var reply Reply
	var replay bool
	err = pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		q := New(tx)
		// Acquire in a separate statement so a waiting retry gets a fresh snapshot.
		if err := q.lockRequest(ctx, scope.lockKey()); err != nil {
			return err
		}
		previous, err := q.findCommand(ctx, scope)
		if err == nil {
			if !bytes.Equal(previous.RequestHash, digest[:]) {
				return ErrKeyReused
			}
			reply = Reply{Status: previous.StatusCode, Body: previous.Response, ETag: previous.Etag}
			replay = true
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		var messages []Message
		reply, messages, err = apply(ctx, q)
		if err != nil {
			return err
		}
		id := uuid.New()
		if reply.Body == nil {
			reply.Body = []byte{}
		}
		err = q.saveCommand(ctx, saveCommandParams{
			ID: id, WorkspaceID: scope.WorkspaceID, ProjectID: scope.ProjectID,
			ActorID: scope.ActorID, SessionID: scope.SessionID, Operation: scope.Operation,
			RequestKey: scope.RequestKey, RequestHash: digest[:],
			StatusCode: reply.Status, Response: reply.Body, Etag: reply.ETag,
		})
		if err != nil {
			return err
		}
		for _, m := range messages {
			err = q.enqueue(ctx, enqueueParams{
				WorkspaceID: scope.WorkspaceID, ProjectID: scope.ProjectID, CommandID: id,
				Topic: m.Topic, DeliveryKey: m.DeliveryKey, Payload: m.Payload,
				ProviderIdempotent: m.ProviderIdempotent, MaxAttempts: m.MaxAttempts,
				Due: optionalTime(m.Due), Deadline: optionalTime(m.Deadline),
			})
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Reply{}, false, err
	}
	return reply, replay, nil
}

func optionalTime(t time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: t.UTC(), Valid: !t.IsZero()}
}

// Lease reaps a bounded batch before taking a due job. Each statement commits
// independently so recovery persists even when no work is ready.
func Lease(ctx context.Context, pool *pgxpool.Pool, workspace, project uuid.UUID, duration time.Duration) (OutboxJob, error) {
	if duration < time.Millisecond {
		return OutboxJob{}, ErrInvalidCommand
	}
	q := New(pool)
	if _, err := q.RecoverJobs(ctx, RecoverJobsParams{WorkspaceID: workspace, ProjectID: project}); err != nil {
		return OutboxJob{}, err
	}
	return q.leaseJob(ctx, leaseJobParams{WorkspaceID: workspace, ProjectID: project, LeaseMs: duration.Milliseconds()})
}

type Outcome string

const (
	Delivered        Outcome = "delivered"
	PermanentFailure Outcome = "permanent"
	RetryableFailure Outcome = "retryable"
	Unknown          Outcome = "unknown"
)

// Finish accepts only a current lease. RetryableFailure means the provider
// definitely did not deliver. Use Unknown when delivery cannot be determined.
func Finish(ctx context.Context, pool *pgxpool.Pool, job OutboxJob, outcome Outcome, delay time.Duration) (OutboxJob, error) {
	if delay < 0 {
		return OutboxJob{}, ErrInvalidCommand
	}
	switch outcome {
	case Delivered, PermanentFailure, RetryableFailure, Unknown:
	default:
		return OutboxJob{}, ErrInvalidCommand
	}
	updated, err := New(pool).finishJob(ctx, finishJobParams{ID: job.ID, WorkspaceID: job.WorkspaceID, ProjectID: job.ProjectID, Version: job.Version, LeaseToken: job.LeaseToken, Outcome: string(outcome), DelayMs: delay.Milliseconds()})
	if errors.Is(err, pgx.ErrNoRows) {
		return OutboxJob{}, ErrLostLease
	}
	return updated, err
}
