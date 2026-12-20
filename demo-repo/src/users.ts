import { randomBetween, sleep } from "./sleep.ts";

export const userStore = new Map<string, { name: string }>();

// Writes after 0–12 ms of simulated I/O.
export async function saveUser(id: string, name: string): Promise<void> {
  await sleep(randomBetween(0, 12));
  userStore.set(id, { name });
}
