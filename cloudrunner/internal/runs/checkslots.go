package runs

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// checkSlots shares the places for checks between the people who ask for them,
// so that nobody can keep everyone else's checks from running: one person gets
// at most maxPerPerson of the places, and with few places half of them, rounded
// up. The rest of their checks wait, and a place that becomes free goes to whoever waits and has
// the fewest checks running. So more places are places for more people.
type checkSlots struct {
	size       int // checks at once
	perPerson  int // of one person at once, and as many more may wait
	maxWaiting int // of everyone; more are refused right away

	mu      sync.Mutex
	used    int
	running map[string]int
	waiting []*checkWaiter // in the order they came
}

const maxPerPerson = 2

type checkWaiter struct {
	person string
	ready  chan struct{} // closed when it has a place
}

func newCheckSlots(size int) *checkSlots {
	return &checkSlots{size: size, perPerson: min(maxPerPerson, (size+1)/2), maxWaiting: 2 * size, running: map[string]int{}}
}

// take waits up to wait for a place. ErrTooManyChecks: there was none in that
// time, or too many wait already. Every place taken needs a release.
func (s *checkSlots) take(ctx context.Context, person string, wait time.Duration) error {
	s.mu.Lock()
	// Whoever waits while places are free is at their own limit, so nobody is overtaken.
	if s.used < s.size && s.running[person] < s.perPerson {
		s.grantLocked(person)
		s.mu.Unlock()
		return nil
	}
	mine := 0
	for _, w := range s.waiting {
		if w.person == person {
			mine++
		}
	}
	if mine >= s.perPerson || len(s.waiting) >= s.maxWaiting {
		s.mu.Unlock()
		return ErrTooManyChecks
	}
	w := &checkWaiter{person: person, ready: make(chan struct{})}
	s.waiting = append(s.waiting, w)
	s.mu.Unlock()

	timer := time.NewTimer(wait)
	defer timer.Stop()
	err := ErrTooManyChecks
	select {
	case <-w.ready:
		return nil
	case <-timer.C:
	case <-ctx.Done():
		err = ctx.Err()
	}
	s.mu.Lock()
	for i, other := range s.waiting {
		if other == w {
			s.waiting = append(s.waiting[:i], s.waiting[i+1:]...)
			s.mu.Unlock()
			return err
		}
	}
	s.mu.Unlock()
	// It got its place just as it stopped waiting.
	if ctx.Err() == nil {
		return nil
	}
	s.release(person)
	return err
}

func (s *checkSlots) grantLocked(person string) {
	s.used++
	s.running[person]++
}

// release gives a place back, and on to the next check that waits.
func (s *checkSlots) release(person string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.used--
	if s.running[person]--; s.running[person] == 0 {
		delete(s.running, person)
	}
	for s.used < s.size {
		next := -1
		for i, w := range s.waiting {
			if n := s.running[w.person]; n < s.perPerson && (next < 0 || n < s.running[s.waiting[next].person]) {
				next = i
			}
		}
		if next < 0 {
			return
		}
		w := s.waiting[next]
		s.waiting = append(s.waiting[:next], s.waiting[next+1:]...)
		s.grantLocked(w.person)
		close(w.ready)
	}
}

// CheckTimeError refuses a check of someone whose checks used up their time.
type CheckTimeError struct{ Wait time.Duration }

func (e *CheckTimeError) Error() string {
	return fmt.Sprintf("this person's checks used up their time, the next can start in %s", e.Wait.Round(time.Second))
}

// checkTime limits how long the checks of one person may run in an hour:
// checks are free, so nobody may compute with them around the clock. What was
// used comes back evenly over the hour.
type checkTime struct {
	perHour time.Duration // 0: no limit

	mu   sync.Mutex
	used map[string]usedTime
}

type usedTime struct {
	time time.Duration
	at   time.Time
}

func newCheckTime(perHour time.Duration) *checkTime {
	return &checkTime{perHour: perHour, used: map[string]usedTime{}}
}

// usedLocked is how much of a person's used time still counts.
func (c *checkTime) usedLocked(person string, now time.Time) time.Duration {
	u := c.used[person]
	// Compared as a float: of someone new, who has the zero time, it is more than a Duration holds.
	back := now.Sub(u.at).Hours() * float64(c.perHour)
	if back >= float64(u.time) {
		return 0
	}
	return u.time - time.Duration(back)
}

// allow returns a CheckTimeError when the person has no time left.
func (c *checkTime) allow(person string, now time.Time) error {
	if c.perHour == 0 {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	over := c.usedLocked(person, now) - c.perHour
	if over < 0 {
		return nil
	}
	// Until a minute's worth has come back, so the next refusal isn't one check away.
	return &CheckTimeError{Wait: time.Duration(float64(over)/float64(c.perHour)*float64(time.Hour)) + time.Minute}
}

// spend counts the time a check ran, at least a second.
func (c *checkTime) spend(person string, ran time.Duration, now time.Time) {
	if c.perHour == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.used[person] = usedTime{time: c.usedLocked(person, now) + max(ran, time.Second), at: now}
}

// evict forgets people whose time has all come back.
func (c *checkTime) evict(now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for person := range c.used {
		if c.usedLocked(person, now) == 0 {
			delete(c.used, person)
		}
	}
}
