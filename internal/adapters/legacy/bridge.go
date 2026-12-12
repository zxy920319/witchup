// Package legacy is an opt-in compatibility adapter for isolated M1 runs.
// Node and the locked dependencies are only required when using this adapter.
package legacy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/zxy920319/witchup/internal/core/recovery"
)

var ErrUnavailable = errors.New("legacy recovery adapter unavailable")

// Bridge uses a trusted checkout. Input bytes go through stdin, never argv.
type Bridge struct{ Checkout string }

type boundedOutput struct {
	buf      bytes.Buffer
	limit    int
	exceeded bool
}

func (w *boundedOutput) Write(p []byte) (int, error) {
	if len(p) > w.limit-w.buf.Len() {
		w.exceeded = true
		return 0, recovery.ErrLimit
	}
	return w.buf.Write(p)
}

func (b Bridge) run(raw []byte, limit int, args ...string) ([]byte, error) {
	if !filepath.IsAbs(b.Checkout) {
		return nil, ErrUnavailable
	}
	inputLimit := recovery.MaxBytes
	if len(args) > 0 && args[0] == "migration" {
		inputLimit = recovery.MigrationLimit
	}
	if len(raw) > inputLimit {
		return nil, recovery.ErrLimit
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	script := filepath.Join(b.Checkout, "internal", "adapters", "legacy", "bridge.mjs")
	cmd := exec.CommandContext(ctx, "node", append([]string{"--experimental-strip-types", script}, args...)...)
	cmd.Env = []string{}
	for _, name := range []string{"SystemRoot", "TEMP", "TMP", "TMPDIR"} {
		if v, ok := os.LookupEnv(name); ok {
			cmd.Env = append(cmd.Env, name+"="+v)
		}
	}
	cmd.Stdin = bytes.NewReader(raw)
	out := boundedOutput{limit: limit}
	cmd.Stdout = &out
	err := cmd.Run()
	if out.exceeded {
		return nil, recovery.ErrLimit
	}
	if ctx.Err() != nil {
		return nil, ErrUnavailable
	}
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			switch exit.ExitCode() {
			case 42:
				return nil, recovery.ErrInvalid
			case 43:
				return nil, recovery.ErrLimit
			}
		}
		return nil, ErrUnavailable
	}
	return out.buf.Bytes(), nil
}

func (b Bridge) Validate(raw []byte) error {
	return b.validate(raw, "validate")
}

// MigrationBridge adds the offline credential gate to schema and graph checks.
type MigrationBridge struct{ Bridge }

func (b MigrationBridge) Validate(raw []byte) error {
	return b.validate(raw, "migration")
}

func (b Bridge) validate(raw []byte, mode string) error {
	out, err := b.run(raw, 32, mode)
	if err != nil {
		return err
	}
	if string(out) != "valid" {
		return ErrUnavailable
	}
	return nil
}

func (b Bridge) Markdown(raw []byte) ([]byte, error) {
	return b.run(raw, recovery.MaxBytes, "markdown")
}

func (b Bridge) Decode(media string, raw []byte) (recovery.Dimensions, error) {
	out, err := b.run(raw, 256, "image", media)
	var dims recovery.Dimensions
	if err != nil {
		return dims, err
	}
	if json.Unmarshal(out, &dims) != nil {
		return dims, ErrUnavailable
	}
	return dims, nil
}
