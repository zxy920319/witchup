//go:build !linux

package secretfiles

// Do not substitute Windows DPAPI or fall back to a development key.
func readKeys(string, ...string) ([]key, error) { return nil, ErrKey }
