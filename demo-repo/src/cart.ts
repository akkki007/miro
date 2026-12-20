// One cart instance shared across callers.
export const cart = {
  items: [] as string[],
  clear() {
    this.items = [];
  },
  add(item: string) {
    this.items.push(item);
  },
};
