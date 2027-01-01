import { fetchMinuteBars, stocksConfigured } from "./minute-bars.js";
import { applyPrices, priceTargets, sessionMinute } from "./early-prices.js";
import { NEWS_INTERVAL_MS, NEWS_FRESH_MS, REFRESH_MS, useful } from "@rarebird/contracts";
import { blobConfigured, MemoryRepository, type MemoryLease } from "./blob-memory.js";
import { iso, pruneMemory, type Memory } from "./memory.js";
import { collectMinuteNews, collectProviders, type Collection } from "./providers.js";
import {
  deduplicate,
  developing,
  eligibleForScoring,
  mappingId,
  screenPriorReports,
} from "./matching.js";
import { dimensions, scoringInput, type Mapping } from "./scoring.js";
import {
  evaluateTypeSafe,
  typesafeConfigured,
  type TypeSafeInput,
  type TypeSafeResult,
} from "./typesafe.js";
import type { TypeSafeUsageLedger } from "./typesafe-usage.js";

export const collectionEnabled = () => process.env.NEWSBEAT_COLLECTION_ENABLED === "true";
export const scoringEnabled = () => process.env.NEWSBEAT_SCORING_ENABLED === "true";
export type RefreshConfig = { scoring: boolean; questionCap: number; callCap: number };
type Evaluate = (input: TypeSafeInput, ledger: TypeSafeUsageLedger) => Promise<TypeSafeResult>;
async function scoreBatch(
  repo: MemoryRepository,
  lease: MemoryLease,
  memory: Memory,
  jobs: Mapping[],
  config: RefreshConfig,
  evaluate?: Evaluate,
) {
  const input = scoringInput(jobs, memory.reports);
  const ledger: TypeSafeUsageLedger = {
    start: (a) =>
      lease.reserve(
        a.request!.request_hash,
        a.attempt_id,
        Object.keys(input.questions).length,
        config.questionCap,
        config.callCap,
        jobs.map((j) => mappingId(j.report, j.stockId)),
      ),
    complete: (id, result) => lease.complete(id, result.status),
  };
  try {
    const result = await (
      evaluate ?? ((input, ledger) => evaluateTypeSafe(input, fetch, { ledger, scope: "events" }))
    )(input, ledger);
    // Validate injected evaluations as well as the production transport.
    for (let i = 0; i < jobs.length; i++)
      for (const dimension of dimensions) {
        const value = result.answers[`m${i}_${dimension}`]?.noul;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
          throw new Error("invalid_judgment");
      }
    jobs.forEach((job, i) => {
      const values = Object.fromEntries(
        dimensions.map((d) => [d, result.answers[`m${i}_${d}`]!.noul]),
      ) as Record<(typeof dimensions)[number], number>;
      job.report.scores[job.stockId] = {
        ...values,
        model: result.model,
        request_hash: result.request_hash,
        scored_at: iso(repo.clock()),
        sequence: ++memory.sequence,
      };
    });
    return true;
  } catch {
    memory.coverage.scoring = "partial";
    memory.coverage.notes.push(
      "Some evidence remains unscored because the model, usage cap or prior reservation prevented evaluation.",
    );
  }
  return false;
}

type SignalDependencies = { bars?: typeof fetchMinuteBars; evaluate?: Evaluate };
type RefreshDependencies = SignalDependencies & {
  collect?: (previous: Memory, now: number) => Promise<Collection>;
};

export function refreshMemory(
  repo: MemoryRepository,
  config: RefreshConfig,
  dependencies: RefreshDependencies = {},
) {
  return publishCollection(repo, { type: "operator", config }, dependencies);
}

async function publishCollection(
  repo: MemoryRepository,
  mode:
    | { type: "operator"; config: RefreshConfig }
    | { type: "minute"; signals?: RefreshConfig; scheduled?: boolean },
  dependencies: RefreshDependencies,
) {
  const minuteNews = mode.type === "minute";
  const config = mode.type === "operator" ? mode.config : undefined;
  const lease = await repo.acquire(mode.type);
  if (!lease) return { status: "already_checked" as const };
  const now = lease.startedAt;
  const { memory: prior, publicEdition } =
    minuteNews && mode.scheduled
      ? await lease.workingEdition()
      : { memory: await repo.workingRead(), publicEdition: false };
  const previous = pruneMemory(prior, now);
  const collection = await (
    dependencies.collect ??
    (minuteNews
      ? (memory: Memory, at: number) => collectMinuteNews(at, fetch, memory.reports)
      : collectProviders)
  )(previous, now);
  if (minuteNews && !collection.sources_ok) {
    // Keep measuring recent evidence during a single missed source. The price
    // timestamp may advance, but it must never make stale news look current.
    const last = Date.parse(previous.generated_at ?? "");
    const recent = () => last <= now && repo.clock() - last < NEWS_FRESH_MS;
    const priceCheck =
      recent() && mode.signals
        ? await screenMinute(repo, lease, previous, mode.signals, dependencies)
        : undefined;
    if (priceCheck) await lease.publish(previous);
    else await lease.release();
    if (mode.scheduled && collection.source_checks === 1 && collection.source_failure) {
      const { source, reason, http_status } = collection.source_failure;
      const failure = { source, reason, ...(http_status && { http_status }) };
      const degraded = publicEdition && previous.coverage.news_sources > 0 && recent();
      console.warn("Scheduled news source failed", {
        status: degraded ? "degraded" : "unavailable",
        ...failure,
      });
      if (degraded)
        return {
          status: "degraded" as const,
          last_success_at: previous.generated_at,
          source_failure: failure,
          ...(priceCheck && { price_check: priceCheck }),
        };
    }
    throw new Error("news_sources_unavailable");
  }
  const newRound =
    !minuteNews ||
    !previous.generated_at ||
    Math.floor(Date.parse(previous.generated_at) / REFRESH_MS) !== Math.floor(now / REFRESH_MS);
  const reports = deduplicate(screenPriorReports(previous.reports), collection.reports);
  const quotes = { ...previous.quotes },
    samples = { ...previous.samples };
  for (const quote of collection.quotes) {
    const old = quotes[quote.beat_id];
    if (old && old.observed_at > quote.observed_at) continue;
    quotes[quote.beat_id] = quote;
    const at = Date.parse(quote.observed_at),
      rows = samples[quote.beat_id] ?? [];
    samples[quote.beat_id] = [
      ...rows.filter(([t]) => t !== at),
      [at, quote.price] as [number, number],
    ]
      .sort((a, b) => a[0] - b[0])
      .slice(-12);
  }
  let memory: Memory = {
    ...previous,
    reports,
    quotes,
    samples,
    generated_at: iso(now),
    coverage: {
      news_round:
        (previous.coverage.news_round ?? 0) + Number(newRound && collection.sources_ok > 0),
      news_requests: collection.source_checks,
      news_sources: collection.sources_ok,
      stock_quotes: Object.keys(quotes).length,
      ...(previous.coverage.price_check && { price_check: previous.coverage.price_check }),
      scoring: config?.scoring
        ? "ready"
        : previous.coverage.price_check && scoringEnabled()
          ? "partial"
          : "disabled",
      notes: [...collection.notes],
      reports_truncated: previous.reports.length + collection.reports.length > 500,
    },
  };
  if (config?.scoring) {
    const control = await repo.control(),
      attempted = new Set(control.value.attempts.flatMap((a) => a.jobs));
    const jobs: Mapping[] = reports
      .filter((r) => eligibleForScoring(r, now))
      .sort(
        (a, b) =>
          Number(developing(b)) - Number(developing(a)) ||
          b.published_at.localeCompare(a.published_at),
      )
      .flatMap((report) =>
        report.candidates
          .filter((id) => !report.scores[id] && !attempted.has(mappingId(report, id)))
          .map((stockId) => ({ report, stockId })),
      )
      .slice(0, 4);
    if (jobs.length) {
      await scoreBatch(repo, lease, memory, jobs, config, dependencies.evaluate);
    }
    if (memory.reports.some((r) => r.candidates.some((id) => !r.scores[id])))
      memory.coverage.scoring = "partial";
  }
  const priceCheck =
    mode.type === "minute" && mode.signals
      ? await screenMinute(repo, lease, memory, mode.signals, dependencies)
      : undefined;
  memory = pruneMemory(memory, repo.clock());
  await lease.publish(memory);
  return {
    status: "published" as const,
    reports: memory.reports.length,
    quotes: priceCheck?.received ?? collection.quotes.length,
    ...(priceCheck && { price_check: priceCheck }),
    scored_matches: memory.reports.reduce((n, r) => n + Object.keys(r.scores).length, 0),
    scoring: memory.coverage.scoring,
  };
}
const cap = (name: string, fallback: number, ceiling: number) => {
  if (process.env[name] === undefined) return fallback;
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= 0 ? Math.min(value, ceiling) : 0;
};
// Authorized news-only refreshes and the scheduler share the minute reservation.
export function refreshNewsOnly(repo: MemoryRepository, fetcher: typeof fetch = fetch) {
  return refreshScheduledMinute(repo, undefined, {
    collect: (memory, now) => collectMinuteNews(now, fetcher, memory.reports),
  });
}

export function refreshScheduledMinute(
  repo: MemoryRepository,
  signals?: RefreshConfig,
  dependencies: RefreshDependencies = {},
) {
  return publishCollection(repo, { type: "minute", signals }, dependencies);
}

// Only the scheduled route can acknowledge a missed source against a fresh public edition.
export function refreshCronMinute(
  repo: MemoryRepository,
  signals?: RefreshConfig,
  dependencies: RefreshDependencies = {},
) {
  return publishCollection(repo, { type: "minute", signals, scheduled: true }, dependencies);
}

export async function runRefresh(mode: "news" | "full" | "signals" = "full") {
  if (!collectionEnabled()) return { status: "disabled" as const };
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production")
    return { status: "preview_disabled" as const };
  if (process.env.VERCEL_ENV && !blobConfigured())
    return { status: "storage_not_configured" as const };
  const repo = new MemoryRepository();
  if (mode === "news") return refreshNewsOnly(repo);
  if (mode === "signals") {
    if (process.env.NEWSBEAT_EARLY_SIGNALS_ENABLED !== "true" || !stocksConfigured())
      return refreshCronMinute(repo);
    return refreshCronMinute(repo, {
      scoring: scoringEnabled() && typesafeConfigured(),
      questionCap: cap("NEWSBEAT_DAILY_QUESTION_CAP", 72, 72),
      callCap: cap("NEWSBEAT_DAILY_CALL_CAP", 6, 6),
    });
  }
  return refreshMemory(repo, {
    scoring: scoringEnabled() && typesafeConfigured(),
    questionCap: cap("NEWSBEAT_DAILY_QUESTION_CAP", 144, 1000),
    callCap: cap("NEWSBEAT_DAILY_CALL_CAP", 12, 48),
  });
}

function rapidPickup({ report }: Mapping) {
  const lag = Date.parse(report.first_seen_at) - Date.parse(report.published_at);
  return lag >= 0 && lag < 120_000;
}

// One price batch under the same reservation and publication as this minute's news.
async function screenMinute(
  repo: MemoryRepository,
  lease: MemoryLease,
  memory: Memory,
  config: RefreshConfig,
  dependencies: SignalDependencies,
) {
  const now = lease.startedAt;
  const elapsed = sessionMinute(now);
  if (
    elapsed < 0 ||
    Math.floor(repo.clock() / NEWS_INTERVAL_MS) !== Math.floor(now / NEWS_INTERVAL_MS)
  )
    return;
  const feed = process.env.NEWSBEAT_STOCK_FEED === "sip" ? "sip" : "iex";
  const targets = priceTargets(memory, now, feed);
  if (!targets.symbols.length) return;
  const bars = await (dependencies.bars ?? fetchMinuteBars)(
    targets.symbols,
    now,
    feed,
    undefined,
    targets.minutes,
  ).catch(() => null);
  const { quiet, screen, received, comparable } = applyPrices(
    memory,
    targets,
    bars ?? new Map(),
    repo.clock(),
    feed,
  );
  memory.coverage.stock_quotes = Object.keys(memory.quotes).length;
  memory.coverage.scoring = config.scoring ? "partial" : "disabled";
  const check: NonNullable<Memory["coverage"]["price_check"]> = {
    checked_at: iso(now),
    requested: targets.symbols.length,
    received,
    comparable,
    quiet: quiet.length,
    screen,
    scored: 0,
    status: !bars
      ? "unavailable"
      : !received
        ? "no_data"
        : !config.scoring
          ? "scoring_off"
          : "checked",
  };
  memory.coverage.price_check = check;
  // Allow for the model timeout and publishing, even on a slow source minute.
  if (
    config.scoring &&
    repo.clock() - now < 15_000 &&
    quiet.some((j) => !j.report.scores[j.stockId])
  ) {
    const attempts = lease.attempts;
    const attempted = new Set(attempts.flatMap((a) => a.jobs));
    const daily = attempts.filter((a) => iso(a.at).slice(0, 10) === iso(now).slice(0, 10));
    // Unlock a batch each session hour. Pending and failed attempts spend the same budget.
    const capped = {
      scoring: true,
      callCap: Math.min(6, config.callCap, 1 + Math.floor(elapsed / 60)),
      questionCap: Math.min(72, config.questionCap),
    };
    // Two pairs accrue each hour. Combine up to two hours of unused questions
    // into one request when multiple issuers have new evidence at the same time.
    const allowance = Math.min(capped.questionCap, capped.callCap * 2 * dimensions.length);
    const left = allowance - daily.reduce((sum, a) => sum + a.questions, 0);
    const limit =
      daily.length >= capped.callCap ? 0 : Math.min(4, Math.floor(left / dimensions.length));
    const unattempted = ({ report, stockId }: Mapping) =>
      !report.scores[stockId] && !attempted.has(mappingId(report, stockId));
    const jobs: Mapping[] = [];
    for (const job of quiet) {
      if (!unattempted(job)) continue;
      if (limit < 1) {
        check.status = "budget_limit";
        break;
      }
      if (jobs.some((j) => j.stockId === job.stockId || j.report.id === job.report.id)) continue;
      jobs.push(job);
      if (jobs.length >= limit) break;
    }
    const stop = Math.floor(now / NEWS_INTERVAL_MS) * NEWS_INTERVAL_MS;
    // Keep the last unlocked call for a newer rapid pickup awaiting its first full
    // bar. The oldest quiet job sets the deadline: one full bar plus two ticks.
    // Repeated headlines cannot reset that deadline. Never hold for missing prices.
    const hold =
      daily.length + 1 === capped.callCap &&
      jobs.length > 0 &&
      screen.waiting > 0 &&
      quiet.every(
        (job) =>
          !unattempted(job) ||
          (!rapidPickup(job) && Date.parse(job.report.first_seen_at) > stop - 3 * NEWS_INTERVAL_MS),
      ) &&
      targets.jobs.some(
        (job) =>
          !job.ready &&
          job.report.published_at > jobs[0]!.report.published_at &&
          rapidPickup(job) &&
          unattempted(job) &&
          bars?.get(job.symbol)?.at(-1)?.end === stop &&
          sessionMinute(stop + 2 * NEWS_INTERVAL_MS) >= 0,
      );
    if (jobs.length && !hold) {
      if (await scoreBatch(repo, lease, memory, jobs, capped, dependencies.evaluate))
        check.scored = jobs.length;
      else check.status = "scoring_failed";
    }
  }
  for (const { report, stockId } of quiet) {
    const judgment = report.scores[stockId];
    if (!judgment) screen.unreviewed++;
    else if (!useful(judgment)) screen.rejected++;
    else if (judgment.novelty < 0.65) screen.low_novelty++;
    else screen.qualified++;
  }
  if (config.scoring && memory.reports.every((r) => r.candidates.every((id) => r.scores[id])))
    memory.coverage.scoring = "ready";
  return check;
}
