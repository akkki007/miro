package example;

import java.util.HashMap;
import java.util.Map;

/** Static state shared by every test in the JVM. */
public final class Settings {
  private static final Map<String, String> DEFAULTS = Map.of("theme", "light", "currency", "INR");
  private static Map<String, String> current = new HashMap<>(DEFAULTS);

  private Settings() {}

  public static Map<String, String> get() {
    return current;
  }

  public static void setTheme(String theme) {
    current.put("theme", theme);
  }

  public static void reset() {
    current = new HashMap<>(DEFAULTS);
  }
}
