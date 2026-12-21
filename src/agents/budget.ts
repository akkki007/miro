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

/** USD per million tokens, used when the provider does not report a cost. */
export interface TokenPrices {
  inputPerM: number;
  outputPerM: number;
  /** Where the prices came from, for the run log. */
  source: string;
}

// gpt-5-nano pricing ($0.050 / 1M input, $0.400 / 1M output): the fallback when no prices are configured.
export const DEFAULT_PRICES: TokenPrices = { inputPerM: 0.05, outputPerM: 0.4, source: "default (gpt-5-nano rates)" };

/**
 * Reads NIGHTSHIFT_PRICE_INPUT_PER_M and NIGHTSHIFT_PRICE_OUTPUT_PER_M (USD per million tokens)
 * so the spend cap matches the model in use. Both or neither must be set.
 */
export function pricesFromEnv(procEnv: NodeJS.ProcessEnv): TokenPrices {
  const raw = { input: procEnv.NIGHTSHIFT_PRICE_INPUT_PER_M?.trim(), output: procEnv.NIGHTSHIFT_PRICE_OUTPUT_PER_M?.trim() };
  if (!raw.input && !raw.output) return DEFAULT_PRICES;
  const parse = (name: string, v: string | undefined): number => {
    const n = Number(v);
    if (!v || !Number.isFinite(n) || n < 0) throw new Error(`${name} must be a price in USD per million tokens, e.g. 0.4 (got "${v ?? ""}")`);
    return n;
  };
  return {
    inputPerM: parse("NIGHTSHIFT_PRICE_INPUT_PER_M", raw.input),
    outputPerM: parse("NIGHTSHIFT_PRICE_OUTPUT_PER_M", raw.output),
    source: "NIGHTSHIFT_PRICE_INPUT_PER_M / NIGHTSHIFT_PRICE_OUTPUT_PER_M",
  };
}

/**
 * Persistent spend tracker backed by an atomic JSON file so a crash-resume
 * never resets the run's budget.
 */
export class SpendTracker {
  private readonly path: string;
  private readonly runId: string;
  private readonly log?: Logger;
  private readonly prices: TokenPrices;
  private state: BudgetState;

  constructor(opts: { path: string; runId: string; budgetUsd: number; log?: Logger; prices?: TokenPrices }) {
    this.path = opts.path;
    this.runId = opts.runId;
    this.log = opts.log;
    this.prices = opts.prices ?? DEFAULT_PRICES;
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
        : (inTok * this.prices.inputPerM + outTok * this.prices.outputPerM) / 1_000_000;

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
