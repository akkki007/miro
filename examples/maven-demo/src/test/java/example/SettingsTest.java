package example;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class SettingsTest {
  @Test
  void userCanSwitchToDarkTheme() {
    Settings.setTheme("dark");
    assertEquals("dark", Settings.get().get("theme"));
  }

  @Test
  void defaultThemeIsLight() {
    assertEquals("light", Settings.get().get("theme"));
  }

  @Test
  void resetRestoresCurrency() {
    Settings.reset();
    assertEquals("INR", Settings.get().get("currency"));
  }
}
