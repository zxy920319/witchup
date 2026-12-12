package secretfiles

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/zxy920319/witchup/internal/core/authority"
)

func fresh() (k key) { rand.Read(k[:]); return }

type audit struct{ event authority.AuditEvent }

func (a *audit) Record(_ context.Context, e authority.AuditEvent) error { a.event = e; return nil }

func TestMigrationAndRotation(t *testing.T) {
	r := &Runtime{fresh(), fresh()}
	token := "wu2_" + hex.EncodeToString(make([]byte, 32))
	stored, err := r.Digest(token)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	id := authority.Identity{WorkspaceID: "w", ActorID: "agent", Role: authority.Agent, ExpiresAt: now.Add(time.Hour), ProjectScopes: map[string]map[authority.Scope]bool{"p": {authority.Read: true}}}
	calls := 0
	v := AgentVerifier{Keys: r, Lookup: func(_ context.Context, d [32]byte) (authority.Identity, error) {
		calls++
		if d != stored {
			return authority.Identity{}, authority.ErrUnknownCredential
		}
		return id, nil
	}}
	check := func(raw string, want authority.Decision) {
		t.Helper()
		var log audit
		got, err := authority.Check(t.Context(), v, &log, raw, authority.Operation{WorkspaceID: "w", ProjectID: "p", Scope: authority.Read}, now)
		if err != nil || got != want || log.event.Decision != want || strings.Contains(fmt.Sprint(log.event), raw) {
			t.Fatalf("decision %s, expected %s", got, want)
		}
	}
	for _, prefix := range []string{"acb_", "acs_", "", "wu2_bad"} {
		check(prefix+strings.Repeat("a", 64), authority.Unauthenticated)
	}
	if calls != 0 {
		t.Fatal("looked up legacy credential")
	}
	check(token, authority.Allowed)
	id.Role = authority.Owner
	check(token, authority.Unauthenticated)
	id.Role = authority.Agent
	id.Revoked = true
	check(token, authority.TokenRevoked)
	id.Revoked = false
	v.Keys = &Runtime{fresh(), fresh()}
	check(token, authority.Unauthenticated)
	next := "wu2_" + strings.Repeat("f", 64)
	stored, err = v.Keys.Digest(next)
	if err != nil {
		t.Fatal(err)
	}
	check(next, authority.Allowed)
	check(token, authority.Unauthenticated)
	if fmt.Sprintf("%#v", *r) != "[protected runtime]" || fmt.Sprint(r) != "[protected runtime]" {
		t.Fatal("formatted keys")
	}
}
