import { expect, test } from "vitest";
import { getSettings, resetSettings, setTheme } from "../../src/settings.ts";

test("user can switch to dark theme", () => {
  setTheme("dark");
  expect(getSettings().theme).toBe("dark");
});

test("default theme is light", () => {
  expect(getSettings().theme).toBe("light");
});

test("reset restores defaults", () => {
  resetSettings();
  expect(getSettings().currency).toBe("INR");
});

test("settings can be reset after a change", () => {
  setTheme("blue");
  resetSettings();
  expect(getSettings().theme).toBe("light");
});
