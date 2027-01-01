/**
 * Offline walkthrough using explicit synthetic news, judgments and observations.
 * No provider is contacted and no state is written. Run with npm run demo.
 */
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { STOCKS } from "@rarebird/contracts";
import { emptyMemory, makeReport, buildFeed, iso } from "@rarebird/api/core";

const scenarios = [
  {
    id: "quiet",
    label: "Quiet price",
    explanation: "The story is new and the largest observed move stayed below 0.35%.",
  },
  {
    id: "move",
    label: "Price drop",
    inputs: { change: -1.2 },
    explanation:
      "The stock fell from $100 to $98.80. A move of at least 0.5% in either direction qualifies.",
  },
  {
    id: "reversal",
    label: "Spike and reversal",
    inputs: { spike: true },
    explanation:
      "The stock hit $101 before returning to $100.10. That earlier 1% move rules out an early watch.",
  },
  {
    id: "missing",
    label: "Missing baseline",
    inputs: { baseline: false },
    explanation: "The price before publication is missing, so we can’t measure the reaction.",
  },
  {
    id: "repeat",
    label: "Repeat news",
    inputs: { novelty: 0.4 },
    explanation: "The simulated novelty score is 0.40. An early watch requires at least 0.65.",
  },
];

export function createDemo(id = "quiet") {
  const scenario = scenarios.find((item) => item.id === id);
  if (!scenario) throw new Error("Choose a scenario from " + scenarios.map((s) => s.id).join(", "));
  return runFixture(scenario.inputs);
}

function runFixture({ change = 0.1, baseline = true, spike = false, novelty = 0.85 } = {}) {
  const now = Date.parse("2026-01-15T14:30:00.000Z");
  const company = STOCKS.find((stock) => stock.ticker === "NVDA");
  const snapshot = emptyMemory();
  snapshot.epoch = "offline-demo";
  snapshot.generated_at = iso(now);

  // This fictional headline demonstrates company matching and source provenance.
  const report = makeReport(
    "NVIDIA raises revenue guidance after new orders",
    "https://example.invalid/nvidia-guidance",
    "Synthetic example publisher",
    iso(now - 10 * 60_000),
    now - 9 * 60_000,
  );
  if (!company || !report) throw new Error("The demo company could not be resolved");

  // These fixture judgments stand in for a validated TypeSafe response.
  report.scores[company.beat_id] = {
    identity: 0.98,
    relevance: 0.93,
    novelty,
    materiality: 0.82,
    favorable: 0.8,
    adverse: 0.1,
    model: "synthetic-fixture",
    request_hash: "synthetic-example-no-model-request",
    scored_at: iso(now),
    sequence: 1,
  };
  snapshot.reports = [report];

  // The fictional baseline is $100, so a $1 change is a 1% move.
  const price = 100 + change;
  const samples = [];
  if (baseline) samples.push([now - 11 * 60_000, 100]);
  if (spike) samples.push([now - 5 * 60_000, 101]);
  samples.push([now, price]);
  snapshot.samples[company.beat_id] = samples;
  snapshot.quotes[company.beat_id] = {
    beat_id: company.beat_id,
    symbol: company.ticker,
    price,
    observed_at: iso(now),
    collected_at: iso(now),
    provider: "alpaca",
    source_url: "https://alpaca.markets/data",
    kind: "trade",
    feed: "iex",
    prior_close: 100,
    change_percent: change,
  };
  snapshot.coverage = {
    news_requests: 1,
    news_sources: 1,
    stock_quotes: 1,
    scoring: "ready",
    notes: ["Synthetic offline fixture. No collection or model request was made."],
    reports_truncated: false,
  };
  const feed = buildFeed(snapshot, now);
  return { data_source: "synthetic_offline_example", feed };
}

// Keep the headline fixed and let the real selector classify each scenario.
export function createSignalExamples() {
  return scenarios.map(({ inputs, ...scenario }) => {
    const { headline, kind, market } = runFixture(inputs).feed.signals[0];
    const reaction = market.reaction_percent;
    return {
      ...scenario,
      headline,
      kind,
      reaction: reaction === null ? null : Number(reaction.toFixed(2)),
    };
  });
}

export function printDemo(json = false, scenario = "quiet") {
  const result = createDemo(scenario);
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const signal = result.feed.signals[0];
  console.log("NewsBeat · offline walkthrough");
  console.log(
    "All news, judgments and prices below are synthetic fixtures. No provider calls or saved feed.",
  );
  console.log();
  if (!signal) {
    console.log(
      "No finding passed the evidence checks. Inspect the JSON output for the collected report and judgments.",
    );
    return;
  }
  console.log(`${signal.ticker} · ${signal.company}`);
  console.log(signal.headline);
  const report = signal.evidence[0];
  const lag = Date.parse(report.first_seen_at) - Date.parse(report.published_at);
  const market = signal.market;
  console.log("Pickup", lag < 0 ? "unknown" : Math.floor(lag / 1000) + "s");
  console.log(`Finding: ${signal.kind}`);
  if (market.reaction_percent === null) {
    console.log("Measured reaction unavailable");
  } else {
    console.log(`Measured reaction: ${market.reaction_percent.toFixed(2)}%`);
    console.log("Largest observed move", market.peak_abs_percent.toFixed(2) + "%");
    console.log(`Window: ${market.reaction_start} → ${market.reaction_end}`);
  }
  console.log(signal.context);
  console.log(`Source: ${report.source}`);
  console.log();
  console.log("Try --json for the validated feed, evidence and original fixture judgments.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean", default: false },
      scenario: { type: "string", default: "quiet" },
    },
  });
  try {
    printDemo(values.json, values.scenario);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
