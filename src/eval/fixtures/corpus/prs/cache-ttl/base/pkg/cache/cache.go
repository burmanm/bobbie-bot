package cache

import "time"

// Cache keeps values for a fixed time.
type Cache struct {
	ttl   time.Duration
	items map[string]entry
}

type entry struct {
	value   string
	expires time.Time
}

// New returns an empty cache.
func New(ttl time.Duration) *Cache {
	return &Cache{ttl: ttl, items: map[string]entry{}}
}
