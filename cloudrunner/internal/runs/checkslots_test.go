package runs

import (
	"context"
	"errors"
	"testing"
	"time"
)

// waits starts a check that has to wait for a place, and returns once it is in line.
func waits(t *testing.T, s *checkSlots, person string, wait time.Duration) chan error {
	t.Helper()
	inLine := func() int { s.mu.Lock(); defer s.mu.Unlock(); return len(s.waiting) }
	before, done := inLine(), make(chan error, 1)
	go func() { done <- s.take(context.Background(), person, wait) }()
	for deadline := time.Now().Add(5 * time.Second); inLine() == before; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("a check of %s didn't wait", person)
		}
	}
	return done
}

func taken(t *testing.T, s *checkSlots, people ...string) {
	t.Helper()
	for _, person := range people {
		if err := s.take(context.Background(), person, 0); err != nil {
			t.Fatalf("no place for %s: %v", person, err)
		}
	}
}

func TestMorePlacesAreForMorePeople(t *testing.T) {
	for size, most := range map[int]int{1: 1, 2: 1, 3: 2, 4: 2, 16: 2} {
		s := newCheckSlots(size)
		for range most {
			taken(t, s, "eve")
		}
		if err := s.take(context.Background(), "eve", 0); !errors.Is(err, ErrTooManyChecks) {
			t.Errorf("of %d places one person has more than %d: %v", size, most, err)
		}
		if size > 1 {
			taken(t, s, "ann")
		}
	}
}

func TestOnePersonsChecksWaitForTheirOwn(t *testing.T) {
	s := newCheckSlots(4)
	taken(t, s, "eve", "eve")
	third, fourth := waits(t, s, "eve", time.Minute), waits(t, s, "eve", time.Minute)
	if err := s.take(context.Background(), "eve", time.Minute); !errors.Is(err, ErrTooManyChecks) {
		t.Fatalf("a fifth check: %v", err)
	}
	// Everyone else finds a place at once.
	taken(t, s, "ann", "ben")
	s.release("ann")
	select {
	case <-third:
		t.Fatal("a third check of one person runs")
	case <-time.After(20 * time.Millisecond):
	}
	s.release("eve")
	if err := <-third; err != nil {
		t.Fatal(err)
	}
	s.release("eve")
	if err := <-fourth; err != nil {
		t.Fatal(err)
	}
}

func TestAFreePlaceGoesToWhoHasTheFewest(t *testing.T) {
	s := newCheckSlots(4)
	taken(t, s, "eve", "eve", "mallory", "mallory")
	eve, ann, ben := waits(t, s, "eve", time.Minute), waits(t, s, "ann", time.Minute), waits(t, s, "ben", time.Minute)
	for _, next := range []struct {
		ends, who string
		done      chan error
	}{{"eve", "ann", ann}, {"mallory", "ben", ben}, {"mallory", "eve", eve}} {
		s.release(next.ends)
		select {
		case err := <-next.done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s wasn't next", next.who)
		}
	}
}

func TestWaitingEnds(t *testing.T) {
	s := newCheckSlots(1)
	taken(t, s, "eve")
	if err := s.take(context.Background(), "ann", 10*time.Millisecond); !errors.Is(err, ErrTooManyChecks) {
		t.Fatalf("no place in time: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := s.take(ctx, "ann", time.Minute); !errors.Is(err, context.Canceled) {
		t.Fatalf("nobody waits for it: %v", err)
	}
	// At most twice the places wait.
	first, second := waits(t, s, "ann", time.Minute), waits(t, s, "ben", time.Minute)
	if err := s.take(context.Background(), "cleo", time.Minute); !errors.Is(err, ErrTooManyChecks) {
		t.Fatalf("too many wait: %v", err)
	}
	s.release("eve")
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	s.release("ann")
	if err := <-second; err != nil {
		t.Fatal(err)
	}
	s.release("ben")
	if s.used != 0 || len(s.running) != 0 || len(s.waiting) != 0 {
		t.Fatalf("left over: %+v", s)
	}
}

func TestCheckTime(t *testing.T) {
	c, now := newCheckTime(10*time.Minute), time.Now()
	c.spend("eve", 9*time.Minute, now)
	c.spend("ann", 0, now)
	if err := c.allow("eve", now); err != nil {
		t.Fatalf("a minute is left: %v", err)
	}
	c.spend("eve", time.Minute, now)
	var used *CheckTimeError
	if err := c.allow("eve", now); !errors.As(err, &used) || used.Wait != time.Minute {
		t.Fatalf("all time used: %v", err)
	}
	if err := c.allow("ann", now); err != nil {
		t.Fatalf("someone else: %v", err)
	}
	if err := c.allow("eve", now.Add(used.Wait)); err != nil {
		t.Fatalf("after the wait: %v", err)
	}
	c.evict(now.Add(30 * time.Minute))
	if len(c.used) != 1 || c.usedLocked("eve", now.Add(30*time.Minute)) != 5*time.Minute {
		t.Fatalf("half an hour later: %+v", c.used)
	}
	if c.evict(now.Add(61 * time.Minute)); len(c.used) != 0 {
		t.Fatalf("an hour later: %+v", c.used)
	}
	// The highest limit: the whole hour comes back in an hour.
	most := newCheckTime(time.Hour)
	if used := most.usedLocked("eve", now); used != 0 {
		t.Fatalf("someone new: %s", used)
	}
	if most.spend("eve", time.Minute, now); most.usedLocked("eve", now.Add(30*time.Second)) != 30*time.Second {
		t.Fatalf("the highest limit: %+v", most.used)
	}
	none := newCheckTime(0)
	none.spend("eve", time.Hour, now)
	if err := none.allow("eve", now); err != nil {
		t.Fatalf("no limit: %v", err)
	}
}
