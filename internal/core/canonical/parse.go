package canonical

import (
	"bytes"
	"encoding/json"
	"io"
	"strconv"
	"unicode/utf8"
)

// Parse preserves JSON numbers for Encode. Do not let encoding/json silently replace malformed strings or collapse
// duplicate keys before validating an integrity hash.
func Parse(raw []byte) (any, error) {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return nil, ErrInvalid
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if raw[i] != 'u' {
			continue
		}
		n, _ := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		i += 4
		if n < 0xd800 || n > 0xdfff {
			continue
		}
		if n >= 0xdc00 || i+7 > len(raw) || string(raw[i+1:i+3]) != "\\u" {
			return nil, ErrInvalid
		}
		low, _ := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
		if low < 0xdc00 || low > 0xdfff {
			return nil, ErrInvalid
		}
		i += 6
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	value, err := readValue(dec, 0)
	if _, end := dec.Token(); err != nil || end != io.EOF {
		return nil, ErrInvalid
	}
	return value, nil
}
func readValue(d *json.Decoder, depth int) (any, error) {
	if depth > 128 {
		return nil, ErrInvalid
	}
	tok, err := d.Token()
	if err != nil {
		return nil, ErrInvalid
	}
	switch tok {
	case json.Delim('{'):
		obj := map[string]any{}
		for d.More() {
			k, err := d.Token()
			key, ok := k.(string)
			if err != nil || !ok {
				return nil, ErrInvalid
			}
			if _, exists := obj[key]; exists {
				return nil, ErrInvalid
			}
			v, err := readValue(d, depth+1)
			if err != nil {
				return nil, err
			}
			obj[key] = v
		}
		_, err = d.Token()
		return obj, err
	case json.Delim('['):
		var items []any
		for d.More() {
			v, err := readValue(d, depth+1)
			if err != nil {
				return nil, err
			}
			items = append(items, v)
		}
		_, err = d.Token()
		return items, err
	default:
		return tok, nil
	}
}
