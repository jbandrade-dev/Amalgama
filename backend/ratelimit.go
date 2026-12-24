package main

import (
	"sync"
	"time"
)

// TokenBucket is a small concurrency-safe token bucket with an injectable clock.
type TokenBucket struct {
	mu       sync.Mutex
	capacity float64
	refill   float64 // tokens per second
	tokens   float64
	last     time.Time
	now      func() time.Time
}

// NewTokenBucket allows bursts of up to capacity and refills evenly so that
// capacity tokens return every window.
func NewTokenBucket(capacity int, window time.Duration, now func() time.Time) *TokenBucket {
	if now == nil {
		now = time.Now
	}
	if capacity < 1 {
		capacity = 1
	}
	return &TokenBucket{
		capacity: float64(capacity),
		refill:   float64(capacity) / window.Seconds(),
		tokens:   float64(capacity),
		last:     now(),
		now:      now,
	}
}

func (b *TokenBucket) Allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.advanceLocked(b.now())
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (b *TokenBucket) advanceLocked(t time.Time) {
	if el := t.Sub(b.last).Seconds(); el > 0 {
		b.tokens += el * b.refill
		if b.tokens > b.capacity {
			b.tokens = b.capacity
		}
		b.last = t
	}
}

// full reports whether the bucket is idle (completely refilled).
func (b *TokenBucket) full(t time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.advanceLocked(t)
	return b.tokens >= b.capacity
}

// KeyedLimiter keeps one TokenBucket per key and drops idle keys.
type KeyedLimiter struct {
	mu       sync.Mutex
	capacity int
	window   time.Duration
	now      func() time.Time
	buckets  map[string]*TokenBucket
	lastGC   time.Time
}

func NewKeyedLimiter(capacity int, window time.Duration, now func() time.Time) *KeyedLimiter {
	if now == nil {
		now = time.Now
	}
	return &KeyedLimiter{
		capacity: capacity,
		window:   window,
		now:      now,
		buckets:  make(map[string]*TokenBucket),
		lastGC:   now(),
	}
}

func (l *KeyedLimiter) Allow(key string) bool {
	l.mu.Lock()
	t := l.now()
	if t.Sub(l.lastGC) >= l.window {
		for k, b := range l.buckets {
			if b.full(t) {
				delete(l.buckets, k)
			}
		}
		l.lastGC = t
	}
	b, ok := l.buckets[key]
	if !ok {
		b = NewTokenBucket(l.capacity, l.window, l.now)
		l.buckets[key] = b
	}
	l.mu.Unlock()
	return b.Allow()
}

func (l *KeyedLimiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}
