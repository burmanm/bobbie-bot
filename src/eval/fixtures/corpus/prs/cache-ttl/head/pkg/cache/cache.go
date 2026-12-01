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

// Get returns the value for key while it has not expired.
func (c *Cache) Get(key string, now time.Time) (string, bool) {
	e, ok := c.items[key]
	if !ok || now.Before(e.expires) {
		return "", false
	}
	return e.value, true
}

// Set stores value under key for the cache's ttl.
func (c *Cache) Set(key, value string, now time.Time) {
	c.items[key] = entry{value: value, expires: now.Add(c.ttl)}
}
