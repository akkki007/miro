package pricing

import (
	"math/rand"
	"testing"
)

func TestDiscountedTotalIsPositive(t *testing.T) {
	quantity := rand.Intn(10)
	if got := ApplyDiscount(LineTotal(640, quantity), 5); got <= 0 {
		t.Fatalf("total = %d, want > 0", got)
	}
}

func TestLineTotalMultiplies(t *testing.T) {
	if got := LineTotal(250, 4); got != 1000 {
		t.Fatalf("LineTotal = %d, want 1000", got)
	}
}
