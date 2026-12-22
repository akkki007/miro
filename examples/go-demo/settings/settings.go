// Package settings keeps package-level state shared by every test in the package.
package settings

var defaults = map[string]string{"theme": "light", "currency": "INR"}

var current = copyDefaults()

func copyDefaults() map[string]string {
	m := map[string]string{}
	for k, v := range defaults {
		m[k] = v
	}
	return m
}

// Get returns the current settings.
func Get() map[string]string { return current }

// SetTheme changes the theme.
func SetTheme(theme string) { current["theme"] = theme }

// Reset restores the defaults.
func Reset() { current = copyDefaults() }
