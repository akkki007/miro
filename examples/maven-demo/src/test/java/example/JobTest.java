package example;

import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class JobTest {
  @Test
  void backgroundJobCompletes() throws InterruptedException {
    Job job = new Job();
    job.start();
    Thread.sleep(20);
    assertTrue(job.isDone(), "job not done after 20ms");
  }
}
