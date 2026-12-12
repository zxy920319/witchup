package canonical

import (
	"strings"
	"testing"
)

func TestMigrationStringsRetainJSONByteLength(t *testing.T) {
	// JSON.stringify emits literal HTML punctuation. Escaping it as Unicode
	// would add more than any fixed request-envelope allowance.
	value := strings.Repeat("<>&", 4096)
	raw, err := Encode(map[string]any{"text": value})
	if err != nil || string(raw) != `{"text":"`+value+`"}` {
		t.Fatal("unexpected canonical expansion", err)
	}
}
