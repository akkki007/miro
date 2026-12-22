// Package jobs runs work in the background.
package jobs

import (
	"math/rand"
	"sync/atomic"
	"time"
)

// Job finishes after 5 to 35 ms.
type Job struct {
	done atomic.Bool
	wait chan struct{}
}

// Start runs the job in a goroutine.
func (j *Job) Start() {
	j.wait = make(chan struct{})
	go func() {
		time.Sleep(time.Duration(5+rand.Intn(30)) * time.Millisecond)
		j.done.Store(true)
		close(j.wait)
	}()
}

// Done reports whether the job has finished.
func (j *Job) Done() bool { return j.done.Load() }

// Wait blocks until the job has finished.
func (j *Job) Wait() { <-j.wait }
