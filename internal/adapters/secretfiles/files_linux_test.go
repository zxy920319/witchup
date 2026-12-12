package secretfiles

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func directory(t *testing.T, names ...string) string {
	t.Helper()
	dir := t.TempDir()
	must(t, os.Chmod(dir, 0700))
	for _, name := range names {
		k := fresh()
		must(t, os.WriteFile(filepath.Join(dir, name), k[:], 0400))
	}
	return dir
}
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestProtection(t *testing.T) {
	dir := directory(t, "verifier.key", "signing.key")
	offline := directory(t, "backup.key")
	generation, err := Load(dir)
	must(t, err)
	copy, err := generation.SealBackup(offline)
	must(t, err)
	second, err := generation.SealBackup(offline)
	must(t, err)
	if bytes.Equal(copy, second) || bytes.Contains(copy, generation.verifier[:]) || bytes.Contains(copy, generation.signing[:]) {
		t.Fatal("unsafe key backup")
	}
	restored, err := RecoverBackup(offline, copy)
	must(t, err)
	if *restored != *generation {
		t.Fatal("wrong generation")
	}
	rotated := directory(t, "backup.key")
	if _, err := RecoverBackup(rotated, copy); err == nil {
		t.Fatal("wrong recovery key")
	}
	rewrapped, err := restored.SealBackup(rotated)
	must(t, err)
	if _, err := RecoverBackup(offline, rewrapped); err == nil {
		t.Fatal("old backup key accepted")
	}
	restored, err = RecoverBackup(rotated, rewrapped)
	must(t, err)
	if *restored != *generation {
		t.Fatal("rewrap changed key material")
	}
	mixed := directory(t, "verifier.key", "signing.key", "backup.key")
	if _, err := Load(mixed); err == nil {
		t.Fatal("mixed service mount")
	}
	if _, err := generation.SealBackup(mixed); err == nil {
		t.Fatal("mixed recovery mount")
	}
	copy[0] ^= 1
	if _, err := RecoverBackup(offline, copy); err == nil {
		t.Fatal("tampered backup")
	}
	must(t, os.Chmod(filepath.Join(offline, "backup.key"), 0644))
	if _, err := generation.SealBackup(offline); err == nil {
		t.Fatal("public recovery key")
	}
	reused := directory(t)
	must(t, os.WriteFile(filepath.Join(reused, "backup.key"), generation.signing[:], 0400))
	if _, err := generation.SealBackup(reused); err == nil {
		t.Fatal("reused key")
	}
}
func TestRejectFiles(t *testing.T) {
	for _, kind := range []string{"short", "long", "zero", "same", "missing", "symlink", "hardlink", "directory", "public", "parent", "linked parent"} {
		t.Run(kind, func(t *testing.T) {
			dir := directory(t, "signing.key")
			f := filepath.Join(dir, "verifier.key")
			s := filepath.Join(dir, "signing.key")
			k := fresh()
			switch kind {
			case "short":
				must(t, os.WriteFile(f, k[:31], 0400))
			case "long":
				must(t, os.WriteFile(f, append(k[:], 0), 0400))
			case "zero":
				must(t, os.WriteFile(f, make([]byte, 32), 0400))
			case "same":
				b, err := os.ReadFile(s)
				must(t, err)
				must(t, os.WriteFile(f, b, 0400))
			case "missing":
			case "symlink":
				must(t, os.Symlink(filepath.Join(directory(t, "key"), "key"), f))
			case "hardlink":
				must(t, os.Link(filepath.Join(directory(t, "key"), "key"), f))
			case "directory":
				must(t, os.Mkdir(f, 0700))
			case "public":
				must(t, os.WriteFile(f, k[:], 0400))
				must(t, os.Chmod(f, 0644))
			case "parent":
				must(t, os.WriteFile(f, k[:], 0400))
				must(t, os.Chmod(dir, 0755))
			case "linked parent":
				must(t, os.WriteFile(f, k[:], 0400))
				alias := filepath.Join(t.TempDir(), "alias")
				must(t, os.Symlink(dir, alias))
				dir = alias
			}
			if _, err := Load(dir); err != ErrKey {
				t.Fatal("expected redacted key error")
			}
		})
	}
}
