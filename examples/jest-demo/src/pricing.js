exports.lineTotal = (unitPrice, quantity) => unitPrice * quantity;
exports.applyDiscount = (total, percent) => Math.round(total * (1 - percent / 100));
