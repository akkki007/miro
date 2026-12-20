import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface LogEvent {
  type: string;
  runId: string;
  [key: string]: unknown;
}

export interface Logger {
  path: string;
  append(event: LogEvent): void;
}

/**
 * Append-only JSONL run log. Each line is written synchronously so a crash
 * never loses an event that was already reported as logged.
 */
export function createLogger(path: string, now: () => Date = () => new Date()): Logger {
  mkdirSync(dirname(path), { recursive: true });
  return {
    path,
    append(event) {
      appendFileSync(path, `${JSON.stringify({ ts: now().toISOString(), ...event })}\n`);
    },
  };
}
