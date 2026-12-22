package example;

public final class Pricing {
  private Pricing() {}

  public static int lineTotal(int unitPrice, int quantity) {
    return unitPrice * quantity;
  }

  public static int applyDiscount(int total, int percent) {
    return (int) Math.round(total * (1 - percent / 100.0));
  }
}
