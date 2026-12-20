// Module-level state shared by every test in a file.
const defaults = { theme: "light", currency: "INR" };
let current = { ...defaults };

export const getSettings = () => current;
export const setTheme = (theme: string) => {
  current = { ...current, theme };
};
export const resetSettings = () => {
  current = { ...defaults };
};
