package example;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Random;
import org.junit.jupiter.api.Test;

class PricingTest {
  @Test
  void discountedTotalIsPositive() {
    int quantity = new Random().nextInt(10);
    assertTrue(Pricing.applyDiscount(Pricing.lineTotal(640, quantity), 5) > 0, "total must be positive");
  }

  @Test
  void lineTotalMultiplies() {
    assertEquals(1000, Pricing.lineTotal(250, 4));
  }
}
