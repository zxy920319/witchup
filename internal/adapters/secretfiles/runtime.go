// Package secretfiles provides offline migration and Linux service key primitives.
// Device issuance and the credential database belong to the authentication layer.
package secretfiles

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"

	"github.com/zxy920319/witchup/internal/core/authority"
)

var ErrKey = errors.New("unavailable or invalid service key")

type key [32]byte

// Runtime is an immutable generation. Rotate by replacing the complete
// generation and restarting consumers. No previous generation is consulted.
type Runtime struct {
	verifier, signing key
}

func (Runtime) String() string   { return "[protected runtime]" }
func (Runtime) GoString() string { return "[protected runtime]" }

func Load(directory string) (*Runtime, error) {
	pair, err := readKeys(directory, "verifier.key", "signing.key")
	if err != nil || pair[0] == pair[1] {
		return nil, ErrKey
	}
	return &Runtime{pair[0], pair[1]}, nil
}

func mac(k key, domain string, data []byte) [32]byte {
	h := hmac.New(sha256.New, k[:])
	h.Write([]byte(domain))
	h.Write(data)
	var result [32]byte
	h.Sum(result[:0])
	return result
}

// Digest accepts only the new agent credential format. Store only this
// keyed lookup value. Raw credentials must not reach the identity store.
func (r *Runtime) Digest(token string) ([32]byte, error) {
	if r == nil || r.verifier == (key{}) || len(token) != 68 || !strings.HasPrefix(token, "wu2_") {
		return [32]byte{}, authority.ErrUnknownCredential
	}
	var raw [32]byte
	if _, err := hex.Decode(raw[:], []byte(token[4:])); err != nil || hex.EncodeToString(raw[:]) != token[4:] {
		return [32]byte{}, authority.ErrUnknownCredential
	}
	return mac(r.verifier, "witchup/device/v2\x00", raw[:]), nil
}

// AgentVerifier looks up current grants and revocation on every decision.
// An agent token can never authorize an owner.
type AgentVerifier struct {
	Keys   *Runtime
	Lookup func(context.Context, [32]byte) (authority.Identity, error)
}

func (v AgentVerifier) Resolve(ctx context.Context, token string) (authority.Identity, error) {
	digest, err := v.Keys.Digest(token)
	if err != nil || v.Lookup == nil {
		return authority.Identity{}, authority.ErrUnknownCredential
	}
	id, err := v.Lookup(ctx, digest)
	if err != nil {
		return authority.Identity{}, err
	}
	if id.Role != authority.Agent {
		return authority.Identity{}, authority.ErrUnknownCredential
	}
	return id, nil
}

// SealBackup wraps a runtime generation offline. The backup process alone
// receives the separately mounted recovery key. GCM prepends a random nonce.
func (r *Runtime) SealBackup(recoveryDir string) ([]byte, error) {
	aead, k, err := backupCipher(recoveryDir)
	if err != nil || r == nil || r.verifier == (key{}) || r.signing == (key{}) || r.verifier == k || r.signing == k {
		return nil, ErrKey
	}
	var data [64]byte
	defer clear(data[:])
	copy(data[:32], r.verifier[:])
	copy(data[32:], r.signing[:])
	return aead.Seal(nil, nil, data[:], []byte("witchup/runtime-backup/v1")), nil
}

func backupCipher(directory string) (cipher.AEAD, key, error) {
	keys, err := readKeys(directory, "backup.key")
	if err != nil {
		return nil, key{}, ErrKey
	}
	block, err := aes.NewCipher(keys[0][:])
	if err != nil {
		return nil, key{}, ErrKey
	}
	aead, err := cipher.NewGCMWithRandomNonce(block)
	return aead, keys[0], err
}

// RecoverBackup authenticates an archived generation for an isolated restore
// or rewrap. Never install a recovered generation in a live verifier.
func RecoverBackup(recoveryDir string, sealed []byte) (*Runtime, error) {
	aead, k, err := backupCipher(recoveryDir)
	if err != nil || len(sealed) != 64+aead.Overhead() {
		return nil, ErrKey
	}
	data, err := aead.Open(nil, nil, sealed, []byte("witchup/runtime-backup/v1"))
	if err != nil {
		return nil, ErrKey
	}
	defer clear(data)
	r := &Runtime{key(data[:32]), key(data[32:])}
	if r.verifier == (key{}) || r.signing == (key{}) || r.verifier == r.signing || r.verifier == k || r.signing == k {
		return nil, ErrKey
	}
	return r, nil
}
