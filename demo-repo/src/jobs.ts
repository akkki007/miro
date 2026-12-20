import { randomBetween, sleep } from "./sleep.ts";

// A background job that finishes after 10–40 ms.
export class Job {
  done = false;

  start(): void {
    setTimeout(() => {
      this.done = true;
    }, randomBetween(10, 40));
  }

  // Polls every 30 ms instead of resolving when the job finishes.
  async waitUntilDone(): Promise<void> {
    while (!this.done) {
      await sleep(30);
    }
  }
}
