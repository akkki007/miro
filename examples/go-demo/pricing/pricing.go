// Package pricing computes order totals.
package pricing

import "math"

// LineTotal is the price of quantity items.
func LineTotal(unitPrice, quantity int) int { return unitPrice * quantity }

// ApplyDiscount takes percent off and rounds to the nearest rupee.
func ApplyDiscount(total, percent int) int {
	return int(math.Round(float64(total) * (1 - float64(percent)/100)))
}
