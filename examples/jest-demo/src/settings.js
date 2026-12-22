// Module-level state shared by every test in a file.
const defaults = { theme: "light", currency: "INR" };
let current = { ...defaults };

exports.getSettings = () => current;
exports.setTheme = (theme) => {
  current = { ...current, theme };
};
exports.resetSettings = () => {
  current = { ...defaults };
};
