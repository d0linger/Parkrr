package restorectl

import (
	"testing"
	"time"
)

// One client polling hard must not use up the budget of another client
// (the administrator's progress page).
func TestStatusBucketsArePerClient(t *testing.T) {
	c := &Controller{}
	now := time.Now()
	allowed := 0
	for i := 0; i < 100; i++ {
		if c.allowStatusClient("198.51.100.9", now) {
			allowed++
		}
	}
	if allowed != int(statusClientBurst) {
		t.Fatalf("one client got %d requests in a burst, want %d", allowed, int(statusClientBurst))
	}
	if !c.allowStatusClient("203.0.113.4", now) {
		t.Fatal("a second client was throttled by the first client's polling")
	}
	if !c.allowStatusClient("198.51.100.9", now.Add(time.Second)) {
		t.Fatal("the first client's bucket does not refill")
	}
}

func TestStatusClientMapStaysBounded(t *testing.T) {
	c := &Controller{}
	now := time.Now()
	for i := 0; i < maxStatusClients; i++ {
		c.allowStatusClient("client-"+time.Duration(i).String(), now)
	}
	// All buckets refilled a minute later: the map is pruned for a new client.
	if !c.allowStatusClient("late-client", now.Add(time.Minute)) {
		t.Fatal("new client refused although every old bucket had refilled")
	}
	if len(c.statusClients) > maxStatusClients {
		t.Fatalf("status client map grew to %d entries", len(c.statusClients))
	}
}
