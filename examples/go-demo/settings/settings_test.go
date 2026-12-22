package settings

import "testing"

func TestUserCanSwitchToDarkTheme(t *testing.T) {
	SetTheme("dark")
	if got := Get()["theme"]; got != "dark" {
		t.Fatalf("theme = %q, want dark", got)
	}
}

func TestDefaultThemeIsLight(t *testing.T) {
	if got := Get()["theme"]; got != "light" {
		t.Fatalf("theme = %q, want light", got)
	}
}

func TestResetRestoresCurrency(t *testing.T) {
	Reset()
	if got := Get()["currency"]; got != "INR" {
		t.Fatalf("currency = %q, want INR", got)
	}
}
