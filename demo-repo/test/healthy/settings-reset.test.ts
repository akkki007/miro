import { beforeEach, describe, expect, test } from "vitest";
import { getSettings, resetSettings, setTheme } from "../../src/settings.ts";

describe("settings with proper isolation", () => {
  beforeEach(() => resetSettings());
  test("starts with light theme", () => expect(getSettings().theme).toBe("light"));
  test("theme change is applied", () => {
    setTheme("dark");
    expect(getSettings().theme).toBe("dark");
  });
  test("currency is INR", () => expect(getSettings().currency).toBe("INR"));
});
