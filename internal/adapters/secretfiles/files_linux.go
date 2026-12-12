package secretfiles

import (
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// The deployment controls all ancestors of the absolute mount. Pin the
// directory once so a concurrent generation swap cannot mix files.
func readKeys(dir string, names ...string) ([]key, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return nil, ErrKey
	}
	const flags = syscall.O_RDONLY | syscall.O_CLOEXEC | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
	fd, err := syscall.Open(dir, flags|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, ErrKey
	}
	mount := os.NewFile(uintptr(fd), "credentials")
	defer mount.Close()
	var st syscall.Stat_t
	uid := uint32(os.Geteuid())
	if syscall.Fstat(fd, &st) != nil || st.Uid != uid || st.Mode&0077 != 0 {
		return nil, ErrKey
	}
	// A dedicated mount must never expose the recovery key alongside live keys.
	entries, err := mount.Readdirnames(len(names) + 1)
	if err != nil || len(entries) != len(names) {
		return nil, ErrKey
	}
	keys := make([]key, len(names))
	for i, name := range names {
		file, err := syscall.Openat(fd, name, flags, 0)
		if err != nil {
			return nil, ErrKey
		}
		f := os.NewFile(uintptr(file), "protected")
		defer f.Close()
		if syscall.Fstat(file, &st) != nil || st.Uid != uid || st.Mode&syscall.S_IFMT != syscall.S_IFREG ||
			st.Nlink != 1 || st.Size != 32 || (st.Mode&07777 != 0400 && st.Mode&07777 != 0600) {
			return nil, ErrKey
		}
		if _, err := io.ReadFull(f, keys[i][:]); err != nil || keys[i] == (key{}) {
			return nil, ErrKey
		}
	}
	return keys, nil
}
