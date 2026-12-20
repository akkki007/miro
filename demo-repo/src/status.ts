import { randomBetween, sleep } from "./sleep.ts";

// Simulates a service whose latency varies between 0 and 30 ms.
export class StatusService {
  status: "pending" | "ready" = "pending";

  async connect(): Promise<void> {
    await sleep(randomBetween(0, 30));
    this.status = "ready";
  }
}
