const { getSettings, resetSettings, setTheme } = require("../src/settings");

test("user can switch to dark theme", () => {
  setTheme("dark");
  expect(getSettings().theme).toBe("dark");
});

test("default theme is light", () => {
  expect(getSettings().theme).toBe("light");
});

test("reset restores currency", () => {
  resetSettings();
  expect(getSettings().currency).toBe("INR");
});
