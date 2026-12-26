package api

import (
	"net"
	"sync"
)

// limitListener caps open connections per remote address and in all. A
// connection over a cap is closed as soon as it is accepted, before anything
// is read from it: one run pod (or one process run, or any other client) can't
// hold the worker or API port open to exhaust the cloudrunner's memory or
// file descriptors. Workers open one connection at a time and retry refused
// ones; the backend retries its calls.
type limitListener struct {
	net.Listener
	perIP, total int

	mu    sync.Mutex
	open  int
	byIP  map[string]int
	onCap func(ip string) // tests
}

func newLimitListener(l net.Listener, perIP, total int) *limitListener {
	return &limitListener{Listener: l, perIP: perIP, total: total, byIP: map[string]int{}}
}

func (l *limitListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		ip := remoteIP(c)
		l.mu.Lock()
		if l.open >= l.total || l.byIP[ip] >= l.perIP {
			l.mu.Unlock()
			_ = c.Close()
			if l.onCap != nil {
				l.onCap(ip)
			}
			continue
		}
		l.open++
		l.byIP[ip]++
		l.mu.Unlock()
		return &limitedConn{Conn: c, l: l, ip: ip}, nil
	}
}

func (l *limitListener) release(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.open--
	if l.byIP[ip]--; l.byIP[ip] <= 0 {
		delete(l.byIP, ip)
	}
}

func remoteIP(c net.Conn) string {
	host, _, err := net.SplitHostPort(c.RemoteAddr().String())
	if err != nil {
		return c.RemoteAddr().String()
	}
	return host
}

type limitedConn struct {
	net.Conn
	l    *limitListener
	ip   string
	once sync.Once
}

func (c *limitedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { c.l.release(c.ip) })
	return err
}
