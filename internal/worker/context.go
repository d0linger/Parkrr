// Package worker provides lifecycle helpers for background jobs.
package worker

import "context"

// UntilStop returns a context that is cancelled as soon as stop closes (or
// cancel is called, which also ends the watcher goroutine).
func UntilStop(stop <-chan struct{}) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		select {
		case <-stop:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}
