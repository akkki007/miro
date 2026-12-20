export const lineTotal = (unitPrice: number, quantity: number) => unitPrice * quantity;

export const applyDiscount = (total: number, percent: number) => Math.round(total * (1 - percent / 100));

export const formatInr = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;
