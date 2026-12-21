import { existsSync } from "node:fs";
import { readJson, writeJsonAtomic } from "../runner/runState.ts";
import type { Logger } from "../tools/log.ts";

export interface BudgetState {
  budgetUsd: number;
  spentUsd: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export class BudgetExceededError extends Error {
  constructor(spentUsd: number, budgetUsd: number) {
    super(`Budget exceeded: spent $${spentUsd.toFixed(4)} of $${budgetUsd.toFixed(2)} limit.`);
    this.name = "BudgetExceededError";
  }
}

export interface RecordSpendInput {
  inputTokens?: number;
  outputTokens?: number;
  /** Explicit cost in USD; when omitted, estimated conservatively from token counts. */
  costUsd?: number;
  label: string;
}

// Default gpt-5-nano pricing ($0.050 / 1M input, $0.400 / 1M output) when provider omits cost.
const DEFAULT_INPUT_USD_PER_TOKEN = 0.05 / 1_000_000;
const DEFAULT_OUTPUT_USD_PER_TOKEN = 0.4 / 1_000_000;

/**
 * Persistent spend tracker backed by an atomic JSON file so a crash-resume
 * never resets the run's budget.
 */
export class SpendTracker {
  private readonly path: string;
  private readonly runId: string;
  private readonly log?: Logger;
  private state: BudgetState;

  constructor(opts: { path: string; runId: string; budgetUsd: number; log?: Logger }) {
    this.path = opts.path;
    this.runId = opts.runId;
    this.log = opts.log;
    if (existsSync(this.path)) {
      this.state = readJson<BudgetState>(this.path);
    } else {
      this.state = {
        budgetUsd: opts.budgetUsd,
        spentUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        calls: 0,
      };
      writeJsonAtomic(this.path, this.state);
    }
  }

  snapshot(): BudgetState {
    return { ...this.state };
  }

  remainingUsd(): number {
    return Math.max(0, this.state.budgetUsd - this.state.spentUsd);
  }

  assertWithinBudget(): void {
    if (this.state.spentUsd >= this.state.budgetUsd) {
      throw new BudgetExceededError(this.state.spentUsd, this.state.budgetUsd);
    }
  }

  record(input: RecordSpendInput): BudgetState {
    const inTok = Math.max(0, Math.round(input.inputTokens ?? 0));
    const outTok = Math.max(0, Math.round(input.outputTokens ?? 0));
    const cost =
      input.costUsd !== undefined
        ? Math.max(0, input.costUsd)
        : inTok * DEFAULT_INPUT_USD_PER_TOKEN + outTok * DEFAULT_OUTPUT_USD_PER_TOKEN;

    this.state = {
      budgetUsd: this.state.budgetUsd,
      spentUsd: Number((this.state.spentUsd + cost).toFixed(6)),
      inputTokens: this.state.inputTokens + inTok,
      outputTokens: this.state.outputTokens + outTok,
      calls: this.state.calls + 1,
    };
    writeJsonAtomic(this.path, this.state);
    this.log?.append({
      type: "budget.spend",
      runId: this.runId,
      label: input.label,
      inputTokens: inTok,
      outputTokens: outTok,
      costUsd: Number(cost.toFixed(6)),
      totalSpentUsd: this.state.spentUsd,
      budgetUsd: this.state.budgetUsd,
    });
    return this.snapshot();
  }
}
