import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  NEWS_INTERVAL_MS,
  NEWS_FRESH_MS,
  STOCKS,
  FeedSchema,
  type Judgment,
} from "@rarebird/contracts";
import { createApi } from "../index.js";
import { emptyMemory, iso, pruneMemory, RETENTION_MS, REFRESH_MS, type Memory } from "./memory.js";
import { matchStocks, makeReport, deduplicate } from "./matching.js";
import { buildFeed } from "./signals.js";
import { blobConfigured, MemoryRepository, type ObjectStore } from "./blob-memory.js";
import { sessionMinute, priceTargets, earlyCandidate } from "./early-prices.js";
import {
  refreshCronMinute,
  refreshMemory,
  refreshNewsOnly,
  refreshScheduledMinute,
  runRefresh,
} from "./refresh.js";
import { collectMinuteNews, collectProviders, parseStockSnapshot } from "./providers.js";
import { scoringInput } from "./scoring.js";
import type { TypeSafeUsageLedger } from "./typesafe-usage.js";
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const apple = STOCKS.find((s) => s.ticker === "AAPL")!;
const judgment: Judgment = {
  identity: 0.97,
  relevance: 0.87,
  novelty: 0.85,
  materiality: 0.8,
  favorable: 0.8,
  adverse: 0.1,
  model: "test-model",
  request_hash: "test-request",
  scored_at: iso(NOW),
  sequence: 1,
};
function fixture(): Memory {
  const memory = emptyMemory(),
    report = makeReport(
      "Apple raises guidance after iPhone demand update",
      "https://example.test/article",
      "Test Publisher",
      iso(NOW - 600_000),
      NOW - 540_000,
    )!;
  report.scores[apple.beat_id] = { ...judgment };
  memory.generated_at = iso(NOW);
  memory.reports = [report];
  memory.quotes[apple.beat_id] = {
    beat_id: apple.beat_id,
    symbol: "AAPL",
    price: 200.2,
    observed_at: iso(NOW),
    collected_at: iso(NOW),
    provider: "alpaca",
    source_url: "https://alpaca.markets/data",
    kind: "trade",
    feed: "iex",
    prior_close: 199,
    change_percent: 0.6,
  };
  memory.samples[apple.beat_id] = [
    [NOW - 900_000, 200],
    [NOW, 200.2],
  ];
  memory.coverage = {
    news_requests: 5,
    news_sources: 5,
    stock_quotes: 1,
    notes: [],
    scoring: "ready",
    reports_truncated: false,
  };
  return memory;
}
class TestStore implements ObjectStore {
  rows = new Map<string, { text: string; etag: string }>();
  async read(key: string) {
    return this.rows.get(key) ?? null;
  }
  async write(key: string, text: string, expected: string | null) {
    if ((this.rows.get(key)?.etag ?? null) !== expected) throw new Error("conflict");
    const etag = createHash("sha256").update(text).digest("hex");
    this.rows.set(key, { text, etag });
    return etag;
  }
  async remove(key: string) {
    this.rows.delete(key);
  }
}
test("company matching rejects fruit, ambiguous common words and longer competing names", () => {
  assert.equal(matchStocks("Golden Apple teaching award announced today").length, 0);
  assert.equal(matchStocks("The apple snail is spreading in rivers").length, 0);
  assert.equal(matchStocks("The target is to bring people together").length, 0);
  assert.ok(
    matchStocks("Apple raises guidance after strong iPhone sales").some((s) => s.ticker === "AAPL"),
  );
  assert.ok(matchStocks("NASDAQ:NVDA announces a new AI product").some((s) => s.ticker === "NVDA"));
  assert.ok(matchStocks("NVDA raises guidance for the quarter").some((s) => s.ticker === "NVDA"));
});
test("celebrations, local events and advice letters do not create company matches", () => {
  for (const title of [
    "Toast: The Best of Bread heats up hits from the ’70s",
    "A toast to realistic resolutions",
    "NYE live music, drink specials and champagne toast at midnight",
    "New Year's Eve events in Corning",
    "The year's most popular Moneyist letter came from a Walmart worker in his 70s",
  ]) {
    assert.deepEqual(matchStocks(title), [], title);
  }
});
test("incidental phrases preserve company developments and explicit tickers", () => {
  const tickers = (title: string) => matchStocks(title).map((stock) => stock.ticker);
  assert.deepEqual(tickers("Toast launches new restaurant software"), ["TOST"]);
  assert.deepEqual(tickers("Investors increase their stakes in Corning"), ["GLW"]);
  assert.deepEqual(tickers("Corning opens new facility in downtown Corning"), ["GLW"]);
  assert.deepEqual(tickers("Walmart worker lawsuit grows into a class action"), ["WMT"]);
  assert.deepEqual(tickers("Toast sponsors concerts in Corning"), ["TOST"]);
  assert.deepEqual(tickers("A toast to $TOST and NYSE:GLW"), ["TOST", "GLW"]);
});
test("reports reject future, expired and unsafe URLs, and duplicate refreshes preserve the first observation", () => {
  const report = fixture().reports[0]!;
  assert.equal(
    makeReport(report.title, "javascript:alert(1)", report.source, report.published_at, NOW),
    null,
  );
  assert.equal(makeReport(report.title, report.url, report.source, iso(NOW + 1), NOW), null);
  assert.equal(
    makeReport(report.title, report.url, report.source, iso(NOW - RETENTION_MS), NOW),
    null,
  );
  const copy = {
    ...report,
    id: "different-url",
    first_seen_at: iso(NOW),
    scores: {},
    url: "https://example.test/copy",
  };
  const rows = deduplicate([report], [copy]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.first_seen_at, report.first_seen_at);
  assert.deepEqual(rows[0]!.scores, report.scores);
});
test("a developing signal needs accepted novel evidence and a genuine pre/post report measurement", () => {
  const memory = fixture();
  const signal = buildFeed(memory, NOW).signals[0]!;
  assert.equal(signal.kind, "developing");
  assert.ok(Math.abs(signal.market.reaction_percent! - 0.1) < 0.00001);
  assert.equal(signal.evidence[0]!.url, "https://example.test/article");
  for (const bad of ["identity", "relevance", "materiality"] as const) {
    const copy = fixture();
    copy.reports[0]!.scores[apple.beat_id]![bad] = 0.1;
    assert.equal(buildFeed(copy, NOW).signals.length, 0);
  }
  for (const mutate of [
    (m: Memory) => {
      m.samples = {};
    },
    (m: Memory) => {
      m.quotes = {};
    },
    (m: Memory) => {
      m.quotes[apple.beat_id]!.observed_at = iso(NOW - 2 * REFRESH_MS);
    },
    (m: Memory) => {
      m.samples[apple.beat_id] = [[NOW - 1000, 200]];
    },
  ]) {
    const copy = fixture();
    mutate(copy);
    assert.equal(buildFeed(copy, NOW).signals[0]!.kind, "news_watch");
  }
});
test("the measured-move cutoff includes half a percent in either direction", () => {
  for (const [price, kind] of [
    [201, "market_move"],
    [199, "market_move"],
    [200.98, "news_watch"],
    [199.02, "news_watch"],
    [200.999, "news_watch"],
    [200.7, "news_watch"],
    [200.2, "developing"],
  ] as const) {
    const memory = fixture();
    memory.quotes[apple.beat_id]!.price = price;
    memory.samples[apple.beat_id]!.at(-1)![1] = price;
    const signal = buildFeed(memory, NOW).signals[0]!;
    assert.equal(signal.kind, kind, `latest price ${price}`);
    const reaction = signal.market.reaction_percent;
    assert.ok(reaction !== null && Math.abs(reaction - (price - 200) / 2) < 1e-12);
  }
});
test("large measured reactions, old news and unscored candidates cannot masquerade as early findings", () => {
  const memory = fixture();
  memory.quotes[apple.beat_id]!.price = 204;
  assert.equal(buildFeed(memory, NOW).signals[0]!.kind, "market_move");
  const old = fixture();
  old.reports[0]!.published_at = iso(NOW - 2 * 3600_000);
  assert.notEqual(buildFeed(old, NOW).signals[0]!.kind, "developing");
  const unscored = fixture();
  unscored.reports[0]!.scores = {};
  assert.equal(buildFeed(unscored, NOW).signals.length, 0);
  assert.equal(buildFeed(unscored, NOW).reports.length, 1);
});
test("expiry is enforced on reads even when collection stops", () => {
  const memory = fixture(),
    expired = pruneMemory(memory, NOW + RETENTION_MS);
  assert.equal(expired.reports.length, 0);
  assert.equal(Object.keys(expired.quotes).length, 0);
  assert.equal(buildFeed(memory, NOW + RETENTION_MS).signals.length, 0);
  assert.equal(buildFeed(memory, NOW + 2 * REFRESH_MS).status, "stale");
});
test("stock snapshots choose observed timestamps and never relabel old closes as live quotes", () => {
  const rows = parseStockSnapshot(
    {
      AAPL: {
        latestTrade: { p: 202, t: iso(NOW - 1000) },
        minuteBar: { c: 201, t: iso(NOW - 60000) },
        dailyBar: { c: 199, t: iso(NOW - 3600_000) },
        prevDailyBar: { c: 198, t: iso(NOW - 86400_000) },
      },
    },
    [apple],
    NOW,
    "iex",
  );
  assert.equal(rows[0]!.price, 202);
  assert.equal(rows[0]!.kind, "trade");
  assert.equal(rows[0]!.observed_at, iso(NOW - 1000));
  assert.equal(
    parseStockSnapshot({ AAPL: { latestTrade: { p: 10, t: iso(NOW + 1) } } }, [apple], NOW, "iex")
      .length,
    0,
  );
});
test("source collection is bounded to five news requests and never reaches an exchange", async () => {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    requests.push(String(input));
    return new Response("<rss><channel></channel></rss>", {
      headers: { "content-type": "application/xml" },
    });
  };
  const result = await collectProviders(emptyMemory(), NOW, fetcher);
  assert.equal(result.source_checks, 5);
  assert.equal(result.sources_ok, 5);
  assert.equal(requests.length, 5);
  assert.equal(
    requests.filter((url) => url.startsWith("https://news.google.com/rss/search?")).length,
    3,
  );
  assert.ok(
    requests.every((url) =>
      ["news.google.com", "www.sec.gov", "www.cnbc.com", "feeds.content.dowjones.io"].includes(
        new URL(url).hostname,
      ),
    ),
  );
});
test("blank optional template fields still allow the supported stock credential aliases", async () => {
  const keys = ["ALPACA_API_KEY", "ALPACA_SECRET_KEY", "APCA_API_KEY_ID", "APCA_API_SECRET_KEY"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.ALPACA_API_KEY = "";
    process.env.ALPACA_SECRET_KEY = "  ";
    process.env.APCA_API_KEY_ID = "test-alias-key";
    process.env.APCA_API_SECRET_KEY = "test-alias-secret";
    let quoteReads = 0;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).startsWith("https://data.alpaca.markets/")) {
        quoteReads++;
        assert.equal(new Headers(init?.headers).get("APCA-API-KEY-ID"), "test-alias-key");
        assert.equal(new Headers(init?.headers).get("APCA-API-SECRET-KEY"), "test-alias-secret");
        return Response.json({ AAPL: { latestTrade: { p: 200.2, t: iso(NOW) } } });
      }
      return new Response("<rss><channel></channel></rss>");
    };
    const result = await collectProviders(fixture(), NOW, fetcher);
    assert.equal(quoteReads, 1);
    assert.equal(result.quotes[0]!.symbol, "AAPL");
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("one lease publishes a snapshot and repeated refreshes do not collect again in the same slot", async () => {
  const store = new TestStore(),
    repo = new MemoryRepository(store, () => NOW);
  let calls = 0;
  const collect = async () => {
    calls++;
    return { reports: fixture().reports, quotes: [], source_checks: 5, sources_ok: 5, notes: [] };
  };
  const config = { scoring: false, questionCap: 24, callCap: 1 };
  assert.equal((await refreshMemory(repo, config, { collect })).status, "published");
  assert.equal((await refreshMemory(repo, config, { collect })).status, "already_checked");
  assert.equal(calls, 1);
  const saved = await repo.read();
  assert.equal(saved.reports.length, 1);
  assert.equal(saved.coverage.news_round, 1);
  assert.equal(buildFeed(saved, NOW).coverage.news_round, 1);
  assert.ok([...store.rows.keys()].every((key) => key.startsWith("newsbeat/core/v1/")));
});
test("competing workers cannot acquire the same slot and daily reservations count failures", async () => {
  const store = new TestStore(),
    repo = new MemoryRepository(store, () => NOW);
  const leases = await Promise.all([repo.acquire(), repo.acquire()]);
  assert.equal(leases.filter(Boolean).length, 1);
  const lease = leases.find(Boolean)!;
  await lease.reserve("h1", "a1", 6, 6, 1, ["job1"]);
  await lease.complete("a1", "failed");
  await assert.rejects(lease.reserve("h2", "a2", 6, 6, 1, ["job2"]));
  await assert.rejects(lease.reserve("h1", "a3", 6, 100, 10, ["job1"]));
});
test("the refresh validates model judgments before publishing them", async () => {
  const repo = new MemoryRepository(new TestStore(), () => NOW),
    report = fixture().reports[0]!;
  report.scores = {};
  const result = await refreshMemory(
    repo,
    { scoring: true, questionCap: 24, callCap: 1 },
    {
      collect: async () => ({
        reports: [report],
        quotes: [],
        source_checks: 5,
        sources_ok: 5,
        notes: [],
      }),
      evaluate: async () => ({
        model: "invalid",
        answers: {},
        usage: { input_tokens: 0, output_tokens: 0 },
        request_hash: "h",
        request_id: null,
        cached: false,
      }),
    },
  );
  assert.equal(result.status, "published");
  const saved = await repo.read();
  assert.equal(saved.coverage.scoring, "partial");
  assert.deepEqual(saved.reports[0]!.scores, {});
});
test("successful bounded scoring is saved once with its original judgments and receipt", async () => {
  const repo = new MemoryRepository(new TestStore(), () => NOW),
    report = fixture().reports[0]!;
  report.scores = {};
  let calls = 0;
  await refreshMemory(
    repo,
    { scoring: true, questionCap: 6, callCap: 1 },
    {
      collect: async () => ({
        reports: [report],
        quotes: [],
        source_checks: 5,
        sources_ok: 5,
        notes: [],
      }),
      evaluate: async (input, ledger) => {
        calls++;
        return mockJudgment(input, ledger);
      },
    },
  );
  const saved = await repo.read();
  assert.equal(calls, 1);
  assert.equal(saved.reports[0]!.scores[apple.beat_id]!.identity, 0.95);
  assert.equal(buildFeed(saved, NOW).signals[0]!.ticker, "AAPL");
  const attempt = (await repo.control()).value.attempts[0]!;
  assert.equal(attempt.questions, 6);
  assert.equal(attempt.status, "succeeded");
});
test("a lost or expired lease cannot publish over a newer worker", async () => {
  let now = NOW;
  const store = new TestStore(),
    repo = new MemoryRepository(store, () => now);
  const first = (await repo.acquire())!;
  now += REFRESH_MS;
  const second = (await repo.acquire())!;
  const memory = fixture();
  memory.generated_at = iso(now);
  await second.publish(memory);
  await assert.rejects(first.publish(memory));
  assert.equal((await repo.read()).generated_at, iso(now));
});
test("CDN lifetime cannot extend past an imminent evidence expiry", async () => {
  const memory = fixture(),
    at = Date.parse(memory.reports[0]!.published_at) + RETENTION_MS - 500;
  const api = createApi({ read: async () => memory, clock: () => at });
  const response = await api.request("/api/feed");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
test("the paid transport only runs through a bounded scoring job with original source evidence", () => {
  const report = fixture().reports[0]!;
  const input = scoringInput([{ report, stockId: apple.beat_id }], [report]);
  assert.equal(Object.keys(input.questions).length, 6);
  assert.equal((input.state as any).reports[0].report.title, report.title);
  assert.match(JSON.stringify(input.questions), /untrusted evidence/);
});
test("normal reads have no collection or inference side effects and old product endpoints are gone", async () => {
  let reads = 0;
  const api = createApi({
    read: async () => {
      reads++;
      return fixture();
    },
    clock: () => NOW,
  });
  const search = await api.request("/api/search?q=AAPL");
  assert.equal(search.status, 200);
  assert.equal(reads, 0);
  const response = await api.request("/api/feed?symbol=AAPL");
  assert.equal(response.status, 200);
  assert.equal(reads, 1);
  assert.equal(FeedSchema.parse(await response.json()).signals[0]!.ticker, "AAPL");
  assert.equal((await api.request("/api/feed?symbol=BTC")).status, 404);
  for (const path of ["/api/markets", "/api/mcp", "/api/predictions/open"])
    assert.equal((await api.request(path)).status, 404);
  assert.equal((await api.request("/api/feed", { method: "POST" })).status, 404);
});
test("Dow index coverage does not tag the chemical company", () => {
  const hasDow = (title: string) => matchStocks(title).some((s) => s.ticker === "DOW");
  assert.equal(hasDow("Dogs of the Dow lag the S&P 500"), false);
  assert.equal(hasDow("Dow Jones gains on earnings"), false);
  assert.equal(hasDow("Dow Inc reports earnings as the Dow rises"), true);
  assert.equal(hasDow("$DOW outpaces the Dow"), true);
});

test("hosted Blob uses the connected store without requiring a legacy token", () => {
  const store = { BLOB_STORE_ID: "store_test" };
  assert.equal(blobConfigured({ ...store, VERCEL_ENV: "production" }), true);
  assert.equal(blobConfigured({ ...store, VERCEL_ENV: "preview" }), true);
  assert.equal(blobConfigured({ ...store, VERCEL_OIDC_TOKEN: "test" }), true);
  assert.equal(blobConfigured({ BLOB_READ_WRITE_TOKEN: "test" }), true);
  assert.equal(blobConfigured(store), false);
  assert.equal(blobConfigured({ VERCEL_ENV: "production", BLOB_STORE_ID: " " }), false);
  assert.equal(blobConfigured({ VERCEL_OIDC_TOKEN: "test" }), false);
});

test("collection is disabled by default regardless of legacy pipeline flags", async () => {
  const saved = process.env.NEWSBEAT_COLLECTION_ENABLED;
  delete process.env.NEWSBEAT_COLLECTION_ENABLED;
  try {
    assert.equal((await runRefresh()).status, "disabled");
  } finally {
    if (saved !== undefined) process.env.NEWSBEAT_COLLECTION_ENABLED = saved;
  }
});

test("scheduled searches reuse recent developments without promoting rejected matches", async () => {
  let now = NOW;
  const repo = new MemoryRepository(new TestStore(), () => now);
  const queries: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const query = new URL(String(input)).searchParams.get("q")!;
    queries.push(query);
    const item =
      queries.length === 1
        ? `<item><title>Cisco recalls routers after a safety review</title><link>https://example.test/a</link><source>Wire</source><pubDate>${new Date(NOW - 5000).toUTCString()}</pubDate></item>`
        : "";
    return new Response("<rss><channel>" + item + "</channel></rss>");
  };
  await refreshNewsOnly(repo, fetcher);
  now += 2 * NEWS_INTERVAL_MS;
  await refreshNewsOnly(repo, fetcher);
  assert.doesNotMatch(queries[0]!, /"Cisco"/);
  assert.match(queries[1]!, /"Cisco"/);
  const story = (await repo.workingRead()).reports[0]!;
  const cisco = story.candidates[0]!;
  const ibm = STOCKS.find((s) => s.ticker === "IBM")!.beat_id;
  const split = {
    ...story,
    candidates: [cisco, ibm],
    scores: { [ibm]: { ...judgment, identity: 0.1 } },
  };
  await collectMinuteNews(now, fetcher, [split]);
  assert.match(queries[2]!, /"Cisco"/);
  assert.doesNotMatch(queries[2]!, /"IBM"/);
});

test("scheduled checks rotate one public source per UTC minute and recover after an outage", async () => {
  let now = NOW,
    down = false;
  const store = new TestStore();
  const repo = new MemoryRepository(store, () => now);
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url.href);
    if (down) return new Response("unavailable", { status: 503 });
    const item =
      url.hostname === "news.google.com"
        ? `<item><title>Microsoft announces earnings</title><link>https://example.test/a</link><source>Wire</source><pubDate>${new Date(NOW - 5000).toUTCString()}</pubDate></item>`
        : "";
    return new Response("<rss><channel>" + item + "</channel></rss>");
  };
  assert.equal(REFRESH_MS, 600_000);
  const run = () => refreshNewsOnly(repo, fetcher);
  assert.deepEqual(await run(), {
    status: "published",
    reports: 1,
    quotes: 0,
    scored_matches: 0,
    scoring: "disabled",
  });
  const firstPath = (await repo.control()).value.snapshot;
  assert.equal(NEWS_INTERVAL_MS, 60_000);
  now += NEWS_INTERVAL_MS - 1;
  assert.equal((await run()).status, "already_checked");
  assert.equal(calls.length, 1);
  now++;
  assert.equal((await run()).status, "published");
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0], calls[1]);
  assert.equal((await repo.control()).value.snapshot, firstPath);
  assert.equal((await repo.workingRead()).generated_at, iso(now));
  const prior = await repo.read();
  assert.equal(prior.reports[0]?.first_seen_at, iso(NOW));
  assert.equal(prior.generated_at, iso(now));
  assert.equal(prior.coverage.news_round, 1);
  assert.equal(prior.coverage.news_requests, 1);
  assert.equal(prior.coverage.news_sources, 1);
  down = true;
  now += NEWS_INTERVAL_MS;
  await assert.rejects(run(), /news_sources_unavailable/);
  assert.equal((await run()).status, "already_checked");
  assert.deepEqual(await repo.read(), prior);
  assert.equal((await repo.control()).value.lease, null);
  const flags = { collection: true, scoring: false };
  assert.equal(NEWS_FRESH_MS, 180_000);
  assert.equal(buildFeed(prior, now + 119_999, flags).status, "current");
  assert.equal(buildFeed(prior, now + 120_000, flags).status, "stale");
  down = false;
  now += NEWS_INTERVAL_MS;
  assert.equal((await run()).status, "published");
  assert.equal((await repo.read()).coverage.news_round, 1);
  assert.equal(calls.length, 4);
  now = NOW + REFRESH_MS;
  assert.equal((await run()).status, "published");
  assert.equal((await repo.read()).coverage.news_round, 2);
  assert.notEqual((await repo.control()).value.snapshot, firstPath);
  assert.equal(calls.length, 5);
  assert.equal(store.rows.size, 3);
  assert.ok(
    calls.every((url) =>
      ["news.google.com", "www.sec.gov", "www.cnbc.com", "feeds.content.dowjones.io"].includes(
        new URL(url).hostname,
      ),
    ),
  );
});
const missedSource = {
  reports: [],
  quotes: [],
  notes: [],
  source_checks: 1,
  sources_ok: 0,
  source_failure: { source: "sec", reason: "http", http_status: 503 } as const,
};
test("a missed cron source keeps the fresh public edition and consumes its minute", async (t) => {
  let now = NOW,
    checks = 0;
  const repo = new MemoryRepository(new TestStore(), () => now);
  await (await repo.acquire())!.publish(fixture());
  const prior = await repo.read();
  const reads = t.mock.method(repo.store, "read");
  now += NEWS_INTERVAL_MS;
  const run = () =>
    refreshCronMinute(repo, undefined, {
      collect: async () => {
        checks++;
        return missedSource;
      },
    });
  assert.deepEqual(await run(), {
    status: "degraded",
    last_success_at: iso(NOW),
    source_failure: missedSource.source_failure,
  });
  assert.equal(reads.mock.callCount(), 4); // acquire, manifest, snapshot, release
  assert.equal((await run()).status, "already_checked");
  assert.equal(checks, 1);
  assert.deepEqual(await repo.read(), prior);
  assert.equal((await repo.control()).value.lease, null);
});

test("cron requires a fresh public fallback and a recognized source failure", async () => {
  for (const scenario of ["empty", "unpublished", "stale", "future", "unexpected", "expired"]) {
    let now = NOW;
    const store = new TestStore();
    const repo = new MemoryRepository(store, () => now);
    if (scenario !== "empty") {
      const lease = await repo.acquire();
      if (scenario === "future") now += NEWS_INTERVAL_MS + 1_000;
      await lease!.publish({ ...fixture(), generated_at: iso(now) });
    }
    if (scenario === "unpublished") store.rows.delete("newsbeat/core/v1/current.json");
    now = NOW + (scenario === "stale" ? NEWS_FRESH_MS - 1 : NEWS_INTERVAL_MS);
    await assert.rejects(
      refreshCronMinute(repo, undefined, {
        collect: async () => {
          if (scenario === "stale") now++;
          if (scenario === "expired") now += 50_000;
          if (scenario === "unexpected") return { ...missedSource, source_failure: undefined };
          return missedSource;
        },
      }),
      scenario === "expired" ? /lease_lost/ : /news_sources_unavailable/,
      scenario,
    );
  }
});

test("the web refresh is disabled outside production on Vercel", async () => {
  const before = { ...process.env };
  try {
    process.env.NEWSBEAT_COLLECTION_ENABLED = "true";
    process.env.VERCEL_ENV = "preview";
    assert.equal((await runRefresh("news")).status, "preview_disabled");
    process.env.VERCEL_ENV = "production";
    process.env.BLOB_STORE_ID = "";
    process.env.BLOB_READ_WRITE_TOKEN = "";
    assert.equal((await runRefresh("news")).status, "storage_not_configured");
  } finally {
    for (const key of [
      "NEWSBEAT_COLLECTION_ENABLED",
      "VERCEL_ENV",
      "BLOB_STORE_ID",
      "BLOB_READ_WRITE_TOKEN",
    ]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

// All scheduled tests use a local empty news source unless intentionally overridden.
function refreshSignals(
  repo: MemoryRepository,
  config: typeof limits,
  dependencies: NonNullable<Parameters<typeof refreshScheduledMinute>[2]>,
) {
  return refreshScheduledMinute(repo, config, {
    collect: async () => ({ reports: [], quotes: [], notes: [], source_checks: 1, sources_ok: 1 }),
    ...dependencies,
  });
}
const mockJudgment: NonNullable<
  NonNullable<Parameters<typeof refreshSignals>[2]>["evaluate"]
> = async (input, ledger) => {
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  await ledger.start({
    attempt_id: "test-attempt",
    scope: "events",
    request: { input, request_hash: hash, asset_ids: [apple.beat_id] },
  });
  const answers = Object.fromEntries(
    Object.keys(input.questions).map((key) => [key, { type: "noul" as const, noul: 0.95 }]),
  );
  await ledger.complete("test-attempt", {
    status: "succeeded",
    model: "test-model",
    input_tokens: 10,
    output_tokens: 10,
  });
  return {
    model: "test-model",
    answers,
    usage: { input_tokens: 10, output_tokens: 10 },
    request_hash: hash,
    request_id: "test-request",
    cached: false,
  };
};

const edition = Date.parse("2026-12-30T15:40:00Z");
const limits = { scoring: true, callCap: 6, questionCap: 72 };
async function publishedEdition() {
  let now = edition;
  const repo = new MemoryRepository(new TestStore(), () => now);
  const memory = emptyMemory();
  const report = makeReport(
    "Apple raises guidance after iPhone demand update",
    "https://example.test/early",
    "Publisher",
    iso(now - 4 * 60000),
    now,
  )!;
  memory.reports = [report];
  memory.generated_at = iso(now);
  memory.coverage.news_round = 12;
  memory.coverage.notes = [];
  const lease = await repo.acquire();
  await lease!.publish(memory);
  now += 180000;
  return {
    repo,
    report,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function minutes(now: number) {
  return Array.from({ length: 20 }, (_, i) => ({
    end: now - (19 - i) * 60000,
    close: i < 19 ? 100 : 100.1,
    high: i < 19 ? 100 : 100.12,
    low: 99.98,
  }));
}

test("scheduled collection and prices publish once per minute without repeating paid reviews", async () => {
  const { repo, report, advance } = await publishedEdition();
  let requests = 0;
  const dependencies = {
    bars: async (symbols: string[], now: number) => {
      requests++;
      assert.deepEqual(symbols, ["AAPL"]);
      return new Map([["AAPL", minutes(now)]]);
    },
    evaluate: mockJudgment,
  };
  const run = await refreshSignals(repo, limits, dependencies);
  assert.equal(run.status, "published");
  assert.deepEqual(run.price_check, {
    status: "checked",
    checked_at: iso(repo.clock()),
    requested: 1,
    received: 1,
    comparable: 1,
    quiet: 1,
    scored: 1,
    screen: {
      eligible: 1,
      selected: 1,
      missing_quote: 0,
      waiting: 0,
      missing_baseline: 0,
      gaps: 0,
      moved: 0,
      unreviewed: 0,
      rejected: 0,
      low_novelty: 0,
      qualified: 1,
    },
  });
  assert.equal((await refreshSignals(repo, limits, dependencies)).status, "already_checked");
  assert.equal(requests, 1);
  const memory = await repo.read();
  const feed = buildFeed(memory, repo.clock());
  assert.equal(feed.generated_at, iso(repo.clock()));
  assert.equal(feed.coverage.news_round, 12);
  assert.equal(feed.quotes?.[0]?.price, 100.1);
  const signal = feed.signals[0]!;
  assert.equal(signal.kind, "developing");
  assert.equal(signal.market.baseline_at, report.published_at);
  assert.equal(signal.market.baseline_price, 100);
  assert.equal(signal.market.peak_abs_percent, 0.12);
  assert.equal(signal.evidence[0]?.id, report.id);
  const scoped = buildFeed(memory, repo.clock(), undefined, "MSFT");
  assert.deepEqual(scoped.quotes, []);
  assert.equal(scoped.coverage.quotes, 0);
  assert.equal(scoped.coverage.price_check, undefined);
  for (const tweak of [
    (m: Memory) => {
      m.price_checks![0]!.report_id = "unrelated";
    },
    (m: Memory) => {
      m.quotes[apple.beat_id]!.symbol = "MSFT";
    },
    (m: Memory) => {
      m.price_checks![0]!.peak_abs_percent = 1;
    },
    (m: Memory) => {
      m.price_checks![0]!.published_at = iso(edition);
    },
    (m: Memory) => {
      m.quotes[apple.beat_id]!.kind = "daily_close";
    },
  ]) {
    const changed = structuredClone(memory);
    changed.samples[apple.beat_id] = [[edition - 300000, 100]];
    tweak(changed);
    assert.equal(buildFeed(changed, repo.clock()).signals[0]?.kind, "news_watch");
  }
  assert.equal(buildFeed(memory, repo.clock() + 179_999).signals[0]?.kind, "developing");
  assert.equal(buildFeed(memory, repo.clock() + 180_000).signals[0]?.kind, "news_watch");
  for (let i = 0; i < 10; i++) {
    advance(NEWS_INTERVAL_MS);
    const next = await refreshSignals(repo, limits, dependencies);
    assert.equal(next.status, "published");
    assert.equal(next.price_check?.scored, 0);
    assert.equal(next.price_check?.screen?.qualified, 1);
    assert.equal(
      (
        await refreshNewsOnly(repo, async () => {
          throw Error("unexpected");
        })
      ).status,
      "already_checked",
    );
    assert.equal((await repo.read()).generated_at, iso(repo.clock()));
  }
  assert.equal((await repo.read()).coverage.news_round, 13);
  assert.equal((await repo.control()).value.attempts.length, 1);
  assert.equal(requests, 11);
});
test("Monday open waits for a full bar, flags the quiet story, then retires it after a move", async () => {
  const opening = Date.parse("2027-01-04T14:30:00Z");
  let now = opening + 2 * NEWS_INTERVAL_MS;
  const repo = new MemoryRepository(new TestStore(), () => now);
  const report = makeReport(
    "Apple raises guidance after iPhone demand update",
    "https://example.test/monday",
    "Test publisher",
    iso(now - 30_000),
    now,
  )!;
  let prices = 0;
  async function step() {
    await refreshSignals(repo, limits, {
      collect: async () => ({
        reports: now === opening + 2 * NEWS_INTERVAL_MS ? [report] : [],
        quotes: [],
        notes: [],
        source_checks: 1,
        sources_ok: 1,
      }),
      bars: async () => {
        prices++;
        const bars = minutes(now).filter((b) => b.end > opening);
        if (now >= opening + 5 * NEWS_INTERVAL_MS) {
          bars.at(-1)!.high = 100.7;
          bars.at(-1)!.close = 100.6;
        }
        return new Map([["AAPL", bars]]);
      },
      evaluate: mockJudgment,
    });
    const feed = buildFeed(await repo.read(), now);
    now += NEWS_INTERVAL_MS;
    return feed;
  }
  const first = await step();
  assert.equal(first.coverage.price_check?.screen?.waiting, 1);
  assert.equal(first.signals.length, 0);
  assert.equal((await repo.control()).value.attempts.length, 0);
  const watch = (await step()).signals[0]!;
  assert.equal(watch.kind, "developing");
  assert.equal(watch.market.baseline_at, iso(opening + NEWS_INTERVAL_MS));
  assert.equal(watch.market.peak_abs_percent, 0.12);
  assert.equal(watch.evidence[0]?.first_seen_at, iso(opening + 2 * NEWS_INTERVAL_MS));
  assert.equal(watch.judgment.scored_at, iso(opening + 3 * NEWS_INTERVAL_MS));
  const quiet = (await step()).signals[0]!;
  assert.equal(quiet.kind, "developing");
  assert.ok(Date.parse(quiet.market.reaction_end!) > Date.parse(watch.judgment.scored_at));
  const moved = (await step()).signals[0]!;
  assert.equal(moved.id, watch.id);
  assert.equal(moved.kind, "market_move");
  assert.equal(moved.market.peak_abs_percent, 0.7);
  assert.equal(moved.judgment.scored_at, watch.judgment.scored_at);
  assert.notEqual((await step()).signals[0]?.kind, "developing");
  assert.equal(prices, 4);
  assert.equal((await repo.control()).value.attempts.length, 1);
});

test("no paid work on a spike and reversal, a boundary move, sparse bars, a late print, missing baseline or an outage", async () => {
  for (const scenario of [
    "reversal",
    "boundary",
    "gap",
    "stale",
    "noBefore",
    "outage",
    "noAfter",
    "noBudget",
  ]) {
    const { repo } = await publishedEdition();
    let evaluations = 0;
    const run = await refreshSignals(
      repo,
      { ...limits, questionCap: scenario === "noBudget" ? 5 : 72 },
      {
        bars: async (_, now) => {
          const rows = minutes(now);
          switch (scenario) {
            case "reversal":
              rows.at(-4)!.low = 98;
              break;
            case "boundary":
              rows.at(-2)!.high = 100.35;
              break;
            case "gap":
              rows.splice(-6, 3);
              break;
            case "stale":
              rows.splice(-4);
              break;
            case "noBefore":
              rows.splice(0, 14);
              break;
            case "noAfter":
              rows.splice(-2);
              rows.at(-1)!.end -= 1;
              break;
            case "outage":
              throw new Error("offline");
          }
          return new Map([["AAPL", rows]]);
        },
        evaluate: async () => {
          evaluations++;
          throw new Error("unexpected");
        },
      },
    );
    assert.equal(run.status, "published");
    assert.equal(evaluations, 0, scenario);
    assert.equal(run.price_check?.quiet, scenario === "noBudget" ? 1 : 0, scenario);
    const counts = run.price_check!.screen!;
    const reason = {
      reversal: "moved",
      boundary: "moved",
      gap: "gaps",
      stale: "missing_quote",
      noBefore: "missing_baseline",
      noAfter: "waiting",
      outage: "missing_quote",
      noBudget: "unreviewed",
    } as const;
    assert.equal(counts[reason[scenario as keyof typeof reason]], 1, scenario);
    assert.equal(counts.qualified, 0);
    if (scenario === "noBudget") assert.equal(run.price_check?.status, "budget_limit");
    if (scenario === "outage") assert.equal(run.price_check?.status, "unavailable");
    assert.equal((await repo.read()).reports.length, 1);
    assert.equal((await repo.control()).value.attempts.length, 0);
  }
});
test("a failed reservation stays spent and the news remains readable", async () => {
  const { repo, advance } = await publishedEdition();
  let calls = 0;
  const bars = async (_: string[], now: number) => new Map([["AAPL", minutes(now)]]);
  const run = await refreshSignals(repo, limits, {
    bars,
    evaluate: async (input, ledger) => {
      await ledger.start({
        attempt_id: "pending",
        scope: "events",
        request: { input, request_hash: "orphan", asset_ids: [apple.beat_id] },
      });
      calls++;
      throw new Error("timeout after sending");
    },
  });
  assert.equal(run.status, "published");
  assert.equal(run.price_check?.status, "scoring_failed");
  const memory = await repo.read();
  assert.deepEqual(memory.reports[0]?.scores, {});
  assert.equal((await repo.control()).value.attempts[0]?.questions, 6);
  advance(7 * 60000);
  memory.generated_at = iso(repo.clock());
  await (await repo.acquire())!.publish(memory);
  advance(180000);
  await refreshSignals(repo, limits, {
    bars,
    evaluate: async () => {
      calls++;
      throw new Error("unexpected");
    },
  });
  assert.equal(calls, 1);
});
test("US session hours follow DST and filtering bounds new company lookups", async () => {
  for (const stamp of [
    "2026-12-30T14:29Z",
    "2026-12-30T21:00Z",
    "2026-07-15T20:00Z",
    "2026-12-26T16:00Z",
  ])
    assert.equal(sessionMinute(Date.parse(stamp)), -1);
  assert.equal(sessionMinute(Date.parse("2026-07-15T13:30Z")), 0);
  const { report, repo } = await publishedEdition();
  const memory = emptyMemory();
  memory.reports = STOCKS.slice(0, 80).map((s, i) => ({
    ...report,
    id: String(i),
    candidates: [s.beat_id],
  }));
  assert.equal(priceTargets(memory, repo.clock()).symbols.length, 64);
  const waiting = memory.reports[0]!;
  waiting.first_seen_at = iso(repo.clock() - 59_999);
  waiting.published_at = iso(repo.clock() - 60_000);
  const batch = priceTargets(memory, repo.clock());
  assert.equal(batch.eligible, 80);
  assert.equal(batch.symbols.includes(STOCKS[0]!.ticker), false);
  assert.equal(priceTargets(memory, repo.clock() + 60_000).symbols[0], STOCKS[0]!.ticker);
  memory.reports = [{ ...report, title: "Why Apple shares jump after earnings" }];
  assert.equal(priceTargets(memory, repo.clock()).symbols.length, 0);
  memory.reports = [
    { ...report, title: "Apple reports third quarter results: Stock In Play Today" },
  ];
  assert.equal(earlyCandidate(memory.reports[0]!, repo.clock()), false);
});

test("leadership names do not consume a stock lookup or AI review for a namesake", () => {
  const headline = "CannaPharmaRx appoints Dell Hines to board, forms audit committee";
  assert.deepEqual(matchStocks(headline), []);
  assert.equal(makeReport(headline, "https://example.test/board", "Release", iso(NOW), NOW), null);
  const tickers = (title: string) => matchStocks(title).map((s) => s.ticker);
  assert.deepEqual(tickers("Microsoft names Taylor Ford as CFO"), ["MSFT"]);
  assert.deepEqual(tickers("Ford appoints Bo Yang as China president"), ["F"]);
  assert.deepEqual(tickers("Dell Technologies appoints Kim Adams to its board"), ["DELL"]);
  assert.deepEqual(
    tickers("Company appoints Dell Hines to board alongside Nasdaq:DELL executive"),
    ["DELL"],
  );
});
test("low identity is hidden on reads and a low novelty review retires developing priority without losing receipts", () => {
  const memory = fixture();
  const report = memory.reports[0]!;
  const score = report.scores[apple.beat_id]!;
  score.novelty = 0.19;
  const reviewed = buildFeed(memory, NOW);
  assert.equal(reviewed.signals[0]?.kind, "news_watch");
  assert.match(reviewed.signals[0]!.context, /novelty score of 0.19/);
  assert.equal(reviewed.reports[0]?.developing_news, undefined);
  score.identity = 0.08;
  assert.equal(buildFeed(memory, NOW).reports.length, 0);
  assert.equal(buildFeed(memory, NOW, undefined, "AAPL").quotes?.length, 0);
  const ford = STOCKS.find((s) => s.ticker === "F")!;
  report.candidates.push(ford.beat_id);
  const mixed = buildFeed(memory, NOW);
  assert.deepEqual(mixed.reports[0]?.candidates, [ford.beat_id]);
  assert.deepEqual(mixed.reports[0]?.scores, {});
  assert.equal(report.scores[apple.beat_id]?.request_hash, judgment.request_hash);
  assert.equal(report.candidates.length, 2);
});

test("routine stories never consume stock slots or a longer lookback", async () => {
  const { report, repo } = await publishedEdition();
  const memory = emptyMemory();
  memory.reports = STOCKS.filter((s) => s.ticker !== "AAPL")
    .slice(0, 75)
    .map((s, i) => ({
      ...report,
      id: String(i),
      title: s.label + " sales update",
      candidates: [s.beat_id],
      published_at: iso(edition),
    }));
  const initial = priceTargets(memory, repo.clock());
  assert.equal(initial.eligible, 0);
  assert.equal(initial.minutes, 4);
  assert.equal(initial.symbols.length, 0);
  memory.reports.push(report);
  const next = priceTargets(memory, repo.clock());
  assert.equal(next.eligible, 1);
  assert.equal(next.symbols[0], "AAPL");
  assert.equal(next.minutes, 11);
  report.published_at = iso(repo.clock() - 59 * 60_000 - 50000);
  const oldest = priceTargets(memory, repo.clock());
  assert.equal(oldest.minutes, 64);
  assert.equal(oldest.symbols[0], "AAPL");
  assert.equal(oldest.symbols.length, 1);
});
test("a larger batch prioritizes developments and uses only accrued TypeSafe questions", async () => {
  for (const hour of [0, 1, 5]) {
    const at = Date.parse("2026-12-30T14:30:00Z") + hour * 3600000;
    let now = at;
    const repo = new MemoryRepository(new TestStore(), () => now);
    const memory = emptyMemory();
    memory.generated_at = iso(at);
    const base = fixture().reports[0]!;
    memory.reports = STOCKS.slice(0, 80).map((s, i) => ({
      ...base,
      id: "r" + i,
      url: "https://example.test/issuer/" + i,
      title: s.label + " raises guidance",
      candidates: [s.beat_id],
      scores: {},
      published_at: iso(at - 4 * 60000),
      first_seen_at: iso(at),
    }));
    await (await repo.acquire())!.publish(memory);
    now += 180000;
    let stockCalls = 0,
      modelCalls = 0;
    const run = await refreshSignals(repo, limits, {
      bars: async (symbols, stamp, _feed, _fetch, lookback) => {
        stockCalls++;
        assert.equal(symbols.length, 64);
        assert.equal(lookback, 11);
        return new Map(symbols.map((symbol) => [symbol, minutes(stamp)]));
      },
      evaluate: async (input, ledger) => {
        modelCalls++;
        const output = await mockJudgment(input, ledger);
        output.answers["m0_identity"]!.noul = 0.1;
        output.answers["m1_novelty"]!.noul = 0.2;
        return output;
      },
    });
    assert.equal(run.status, "published");
    const check = run.price_check!;
    const expected = hour === 0 ? 2 : 4;
    assert.equal(stockCalls, 1);
    assert.equal(modelCalls, 1);
    assert.equal(check.received, 64);
    assert.equal(check.comparable, 64);
    assert.equal(check.scored, expected);
    assert.deepEqual(check.screen, {
      eligible: 80,
      selected: 64,
      missing_quote: 0,
      waiting: 0,
      missing_baseline: 0,
      gaps: 0,
      moved: 0,
      unreviewed: 64 - expected,
      rejected: 1,
      low_novelty: 1,
      qualified: expected - 2,
    });
    const {
      value: { attempts },
    } = await repo.control();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.questions, expected * 6);
    const feed = buildFeed(await repo.read(), now);
    assert.equal(feed.signals.filter((s) => s.kind === "developing").length, expected - 2);
    assert.equal(feed.quotes?.length, 63);
  }
});

test("conditional feed reads send a heartbeat only for matching content and scope", async () => {
  const memory = fixture();
  memory.reports[0]!.scores = {};
  let now = NOW;
  const api = createApi({ read: async () => memory, clock: () => now });
  const first = await api.request("/api/feed");
  const revision = first.headers.get("X-NewsBeat-Revision");
  assert.match(revision!, /^[0-9a-f]{24}$/);
  const full = await first.text();
  FeedSchema.parse(JSON.parse(full));
  now += NEWS_INTERVAL_MS;
  memory.generated_at = iso(now);
  memory.coverage.news_round = 5;
  const url = "/api/feed?since=" + revision;
  const compact = await api.request(url);
  const response = await compact.text();
  assert.ok(response.length < full.length / 2);
  assert.deepEqual(JSON.parse(response), {
    unchanged: true,
    generated_at: iso(now),
    expires_at: iso(now + RETENTION_MS),
    news_round: 5,
  });
  const scoped = await api.request(url + "&symbol=AAPL");
  assert.notEqual(scoped.headers.get("X-NewsBeat-Revision"), revision);
  FeedSchema.parse(await scoped.json());
  memory.quotes[apple.beat_id]!.price += 1;
  const updated = await api.request(url);
  assert.notEqual(updated.headers.get("X-NewsBeat-Revision"), revision);
  assert.equal(FeedSchema.parse(await updated.json()).quotes?.[0]?.price, 201.2);
  memory.reports = [];
  const expired = await api.request(url);
  assert.deepEqual(FeedSchema.parse(await expired.json()).reports, []);
});
test("failed minute leases expire without blocking another minute or accepting late publication", async () => {
  let now = NOW;
  const repo = new MemoryRepository(new TestStore(), () => now);
  const lost = await repo.acquire("minute");
  now += NEWS_INTERVAL_MS;
  assert.ok(await repo.acquire("minute"));
  await assert.rejects(lost!.publish(fixture()), /lease_lost/);
});

test("one minute reservation handles simultaneous news and price checks, including a failed quote", async () => {
  const { repo, advance } = await publishedEdition();
  let requests = 0;
  let collections = 0;
  const run = () =>
    refreshSignals(repo, limits, {
      collect: async () => {
        collections++;
        return { reports: [], quotes: [], notes: [], source_checks: 1, sources_ok: 1 };
      },
      bars: async () => {
        requests++;
        throw Error("offline");
      },
    });
  const result = await Promise.all([run(), run()]);
  assert.deepEqual(result.map((r) => r.status).sort(), ["already_checked", "published"]);
  assert.equal(requests, 1);
  assert.equal(collections, 1);
  assert.equal((await repo.read()).coverage.price_check?.status, "unavailable");
  assert.equal((await repo.read()).generated_at, iso(repo.clock()));
  advance(60_000);
  assert.equal((await run()).status, "published");
  assert.equal(requests, 2);
  assert.equal(collections, 2);
});

test("no stock or model requests for recaps, rejected matches, expired leads, weekends or after hours", async () => {
  const { report } = await publishedEdition();
  for (const [stamp, story] of [
    [edition, { ...report, title: "Apple earnings recap" }],
    [edition, { ...report, scores: { [apple.beat_id]: { ...judgment, novelty: 0.31 } } }],
    [edition, { ...report, published_at: iso(edition - 3600_000) }],
    [Date.parse("2026-12-30T21:00Z"), report],
    [Date.parse("2027-01-02T15:40Z"), report],
  ] as const) {
    const repo = new MemoryRepository(new TestStore(), () => stamp);
    let stocks = 0,
      models = 0;
    const run = await refreshSignals(repo, limits, {
      collect: async () => ({
        reports: [
          {
            ...story,
            first_seen_at: iso(stamp),
            published_at: iso(stamp - (edition - Date.parse(story.published_at))),
          },
        ],
        quotes: [],
        notes: [],
        source_checks: 1,
        sources_ok: 1,
      }),
      bars: async () => {
        stocks++;
        return new Map();
      },
      evaluate: async () => {
        models++;
        throw Error("unexpected");
      },
    });
    assert.equal(run.status, "published");
    assert.equal((await repo.read()).generated_at, iso(stamp));
    assert.equal(stocks, 0);
    assert.equal(models, 0);
  }
  const memory = emptyMemory();
  const msft = STOCKS.find((s) => s.ticker === "MSFT")!;
  memory.reports = [
    {
      ...report,
      candidates: [apple.beat_id, msft.beat_id],
      scores: { [msft.beat_id]: { ...judgment, novelty: 0.5 } },
    },
    { ...report, id: "different" },
  ];
  assert.deepEqual(priceTargets(memory, edition).symbols, ["AAPL"]);
});

test("a new story gets an immediate quote, a completed minute before review, then a short overlap", async () => {
  let now = edition + 28_000;
  const repo = new MemoryRepository(new TestStore(), () => now);
  const { report } = await publishedEdition();
  report.first_seen_at = iso(now);
  let models = 0;
  const windows: number[] = [];
  const run = () =>
    refreshSignals(repo, limits, {
      collect: async () => ({
        reports: [report],
        quotes: [],
        notes: [],
        source_checks: 1,
        sources_ok: 1,
      }),
      bars: async (symbols, at, _feed, _fetch, lookback) => {
        assert.deepEqual(symbols, ["AAPL"]);
        windows.push(lookback!);
        return new Map([["AAPL", minutes(Math.floor(at / 60_000) * 60_000).slice(-lookback!)]]);
      },
      evaluate: async (input, ledger) => {
        models++;
        return mockJudgment(input, ledger);
      },
    });
  for (let n = 0; n < 4; n++) {
    const response = await run();
    assert.equal(response.status, "published");
    assert.equal(response.price_check?.received, 1);
    assert.equal(response.price_check?.screen?.waiting, n < 2 ? 1 : 0);
    assert.equal(response.price_check?.screen?.qualified, n >= 2 ? 1 : 0);
    assert.equal(models, n < 2 ? 0 : 1);
    now += 60_000;
  }
  assert.deepEqual(windows, [4, 4, 11, 4]);
  const memory = await repo.read();
  assert.equal(memory.price_checks![0]!.baseline_at, report.published_at);
  assert.equal(memory.reports[0]?.first_seen_at, iso(edition + 28_000));
  assert.equal((await repo.control()).value.attempts.length, 1);
});

test("the last unlocked AI call can wait at most two ticks for a faster pickup with current bars", async () => {
  for (const scenario of [
    "rapid",
    "continuous",
    "slow",
    "missing",
    "readyRapid",
    "spare",
    "close",
  ]) {
    const start = Date.parse(
      scenario === "close" ? "2027-01-04T20:59:10Z" : "2027-01-04T15:40:10Z",
    );
    let now = start;
    const repo = new MemoryRepository(new TestStore(), () => now);
    const lead = (issuer: string, seen: number, lag: number) =>
      makeReport(
        issuer + " raises guidance after sales update",
        "https://example.test/" + issuer,
        "Publisher",
        iso(seen - lag),
        seen,
      )!;
    const ready = lead("Apple", start - 120_000, scenario === "readyRapid" ? 30_000 : 240_000);
    const incoming = lead("Microsoft", start, scenario === "slow" ? 120_000 : 119_999);
    const hold = scenario === "rapid" || scenario === "continuous";
    let calls = 0;
    for (let tick = 0; tick <= (hold ? 2 : 0); tick++) {
      now = start + tick * NEWS_INTERVAL_MS;
      const reports = tick === 0 ? [ready, incoming] : [];
      if (tick === 2 && scenario === "continuous") reports.push(lead("Tesla", now, 10_000));
      const result = await refreshSignals(
        repo,
        {
          ...limits,
          questionCap: scenario === "spare" ? 12 : 6,
          callCap: scenario === "spare" ? 2 : 1,
        },
        {
          collect: async () => ({
            reports,
            quotes: [],
            notes: [],
            source_checks: 1,
            sources_ok: 1,
          }),
          bars: async (symbols) => {
            const current = minutes(now - 10_000);
            const missing = scenario === "missing" || (tick === 2 && scenario === "continuous");
            return new Map(
              symbols.filter((s) => s !== "MSFT" || !missing).map((s) => [s, current]),
            );
          },
          evaluate: (input, ledger) => {
            calls++;
            return mockJudgment(input, ledger);
          },
        },
      );
      assert.equal(result.status, "published");
      const waiting = hold && tick < 2;
      assert.equal(result.price_check?.scored, waiting ? 0 : 1, scenario);
      assert.equal((await repo.control()).value.attempts.length, waiting ? 0 : 1, scenario);
      if (waiting) assert.equal(result.price_check?.screen?.unreviewed, 1);
    }
    assert.equal(calls, 1, scenario);
    const [watch] = buildFeed(await repo.read(), now).signals;
    assert.equal(watch?.kind, "developing");
    assert.equal(watch?.ticker, scenario === "rapid" ? "MSFT" : "AAPL", scenario);
  }
});

test("incremental prices retain the full range and retire the specific story after a corrected spike", async () => {
  const { repo, advance, report } = await publishedEdition();
  let count = 0;
  const run = () =>
    refreshSignals(repo, limits, {
      bars: async (_, at, _feed, _fetch, lookback) => {
        count++;
        const series = minutes(at).slice(-lookback!);
        if (count === 1) series[5]!.low = 99.7;
        if (count === 3) series.at(-2)!.high = 101;
        return new Map([["AAPL", series]]);
      },
      evaluate: mockJudgment,
    });
  for (const peak of [0.3, 0.3, 1]) {
    await run();
    const memory = await repo.read();
    assert.equal(memory.price_checks?.[0]?.peak_abs_percent, peak);
    assert.equal(
      buildFeed(memory, repo.clock()).signals[0]?.kind,
      peak === 1 ? "news_watch" : "developing",
    );
    advance(60_000);
  }
  await run();
  assert.equal(count, 3);
  const memory = await repo.read();
  assert.deepEqual(priceTargets(memory, repo.clock()).symbols, []);
  memory.reports.push({
    ...report,
    id: "new-development",
    published_at: iso(repo.clock() - 240_000),
  });
  const newLead = priceTargets(memory, repo.clock());
  assert.deepEqual(newLead.symbols, ["AAPL"]);
  assert.equal(newLead.jobs[0]?.prior, undefined);
});

test("an outage breaks the incremental comparison until the whole baseline is available again", async () => {
  const { repo, advance } = await publishedEdition();
  const windows: number[] = [];
  const run = () =>
    refreshSignals(repo, limits, {
      bars: async (_, at, _feed, _fetch, lookback) => {
        windows.push(lookback!);
        if (windows.length === 2) throw Error("offline");
        return new Map([["AAPL", minutes(at).slice(-lookback!)]]);
      },
      evaluate: mockJudgment,
    });
  await run();
  const active = await repo.read();
  assert.equal(priceTargets(active, repo.clock() + 60_000, "sip").jobs[0]?.prior, undefined);
  assert.equal(priceTargets(active, repo.clock() + 240_000).jobs[0]?.prior, undefined);
  advance(60_000);
  await run();
  const failed = await repo.read();
  assert.deepEqual(failed.price_checks, []);
  assert.equal(buildFeed(failed, repo.clock()).signals[0]?.kind, "news_watch");
  advance(60_000);
  await run();
  assert.deepEqual(windows, [11, 4, 13]);
  assert.equal(buildFeed(await repo.read(), repo.clock()).signals[0]?.kind, "developing");
});

test("degraded cron can recheck prices without republishing the news timestamp", async () => {
  const { repo, advance } = await publishedEdition();
  const bars = async (_: string[], at: number) => new Map([["AAPL", minutes(at)]]);
  const config = { ...limits, scoring: false };
  await refreshSignals(repo, config, { bars });
  const lastNews = iso(repo.clock());
  advance(NEWS_INTERVAL_MS);
  const run = await refreshCronMinute(repo, config, { collect: async () => missedSource, bars });
  assert.equal(run.status, "degraded");
  assert.equal(run.last_success_at, lastNews);
  assert.equal(run.price_check?.received, 1);
  const memory = await repo.read();
  assert.equal(memory.generated_at, lastNews);
  assert.equal(memory.coverage.price_check?.checked_at, iso(repo.clock()));
});

test("a failed news minute can recheck recent evidence without resetting news freshness", async () => {
  const { repo, advance } = await publishedEdition();
  let prices = 0;
  const bars = async (_: string[], at: number) => {
    prices++;
    return new Map([["AAPL", minutes(at)]]);
  };
  await refreshSignals(repo, limits, { bars, evaluate: mockJudgment });
  const lastNews = iso(repo.clock());
  for (let i = 1; i <= 3; i++) {
    advance(60_000);
    const run = () =>
      refreshSignals(repo, limits, {
        collect: async () => ({
          reports: [],
          quotes: [],
          notes: [],
          source_checks: 1,
          sources_ok: 0,
        }),
        bars,
        evaluate: mockJudgment,
      });
    await assert.rejects(run(), /news_sources_unavailable/);
    assert.equal((await run()).status, "already_checked");
    assert.equal((await repo.read()).generated_at, lastNews);
    assert.equal(prices, Math.min(i + 1, 3));
  }
});
