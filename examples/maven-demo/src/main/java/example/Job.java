package example;

import java.util.concurrent.ThreadLocalRandom;

/** A background job that finishes after 5 to 35 ms. */
public final class Job {
  private volatile boolean done;
  private Thread thread;

  public void start() {
    thread = new Thread(() -> {
      try {
        Thread.sleep(ThreadLocalRandom.current().nextInt(5, 35));
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      done = true;
    });
    thread.start();
  }

  public boolean isDone() {
    return done;
  }

  public void join() throws InterruptedException {
    thread.join();
  }
}
