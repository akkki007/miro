package jobs

import (
	"testing"
	"time"
)

func TestBackgroundJobCompletes(t *testing.T) {
	job := &Job{}
	job.Start()
	time.Sleep(20 * time.Millisecond)
	if !job.Done() {
		t.Fatal("job not done after 20ms")
	}
}
