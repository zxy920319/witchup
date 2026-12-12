package recovery

import (
	"encoding/json"

	"github.com/zxy920319/witchup/internal/core/canonical"
)

func parse(raw []byte) (any, error) {
	value, err := canonical.Parse(raw)
	if err != nil {
		return nil, ErrInvalid
	}
	return value, nil
}

func hashValue(v any) (string, error) {
	b, err := canonical.Encode(v)
	if err != nil {
		return "", ErrInvalid
	}
	return digest(b), nil
}
func object(v any, keys ...string) map[string]any {
	m, ok := v.(map[string]any)
	if !ok || len(m) != len(keys) {
		return nil
	}
	for _, k := range keys {
		if _, ok := m[k]; !ok {
			return nil
		}
	}
	return m
}
func integer(v any) int {
	n, ok := v.(json.Number)
	if !ok {
		return -1
	}
	i, err := canonical.SafeInteger(n)
	if err != nil || int64(int(i)) != i {
		return -1
	}
	return int(i)
}
func str(v any) string { s, _ := v.(string); return s }
