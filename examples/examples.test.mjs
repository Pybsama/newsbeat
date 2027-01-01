import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FeedSchema } from "@rarebird/contracts";
import { createDemo, createSignalExamples } from "./news-to-signal.mjs";
import { readFeed, describeFeed } from "./read-feed.mjs";

test("the public core produces a complete signal offline without providers, storage or keys", () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("The offline demo attempted a network request");
  };
  try {
    const result = createDemo();
    assert.equal(result.data_source, "synthetic_offline_example");
    const feed = FeedSchema.parse(result.feed),
      signal = feed.signals[0];
    assert.equal(feed.coverage.collection_enabled, false);
    assert.equal(feed.coverage.scoring_enabled, false);
    assert.equal(signal.ticker, "NVDA");
    assert.equal(signal.kind, "developing");
    assert.ok(Math.abs(signal.market.reaction_percent - 0.1) < 0.00001);
    assert.equal(signal.judgment.model, "synthetic-fixture");
    assert.equal(signal.evidence[0].source, "Synthetic example publisher");
  } finally {
    globalThis.fetch = original;
  }
});

test("contributors can replay the playground scenarios from the CLI, even without a baseline", () => {
  const file = fileURLToPath(new URL("./news-to-signal.mjs", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [file, ...args], { encoding: "utf8" });
  const missing = run("--scenario", "missing");
  assert.match(missing, /Pickup 60s/);
  assert.match(missing, /Measured reaction unavailable/);
  assert.doesNotMatch(missing, /null|NaN|Window:/);
  const reversal = JSON.parse(run("--scenario", "reversal", "--json"));
  const peak = FeedSchema.parse(reversal.feed).signals[0].market.peak_abs_percent;
  assert.ok(Math.abs(peak - 1) < 1e-8);
  for (const { id, kind } of createSignalExamples())
    assert.equal(createDemo(id).feed.signals[0].kind, kind);
  assert.throws(() => createDemo("unknown"), /Choose a scenario/);
});

test("the playground isolates the effects of price history and novelty on the same story", (t) => {
  const requests = t.mock.method(globalThis, "fetch", () => {
    throw new Error("The playground attempted a network request");
  });
  const examples = createSignalExamples();
  const demo = createDemo().feed.signals[0];
  assert.equal(requests.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(JSON.stringify(examples)), examples);
  assert.ok(
    examples.every((item) => item.headline === demo.headline && item.label && item.explanation),
  );
  assert.deepEqual(
    examples.map(({ id, kind, reaction }) => [id, kind, reaction]),
    [
      ["quiet", "developing", 0.1],
      ["move", "market_move", -1.2],
      ["reversal", "news_watch", 0.1],
      ["missing", "news_watch", null],
      ["repeat", "news_watch", 0.1],
    ],
  );
});

test("the feed client validates one scoped read and preserves original evidence", async () => {
  const fixture = createDemo().feed,
    requests = [];
  const feed = await readFeed({
    symbol: "nvda",
    baseUrl: "http://localhost:3000",
    fetcher: async (url, init) => {
      requests.push({ url: String(url), method: init.method ?? "GET" });
      return Response.json(fixture);
    },
  });
  assert.deepEqual(requests, [
    { url: "http://localhost:3000/api/feed?symbol=NVDA", method: "GET" },
  ]);
  assert.equal(feed.signals[0].evidence[0].url, fixture.signals[0].evidence[0].url);
  assert.match(describeFeed(feed), /NVDA · developing/);
});

test("the read-only example shows collected headlines separately from accepted signals", () => {
  const { feed } = createDemo();
  const reports = feed.reports.map((report) => ({ ...report, scores: {} }));
  const result = describeFeed({ ...feed, reports, signals: [] });
  assert.ok(result.includes("without an accepted signal"));
  assert.ok(result.includes(reports[0].title));
  assert.ok(result.includes(reports[0].url));
  assert.ok(!result.includes("· developing"));
  assert.match(describeFeed({ ...feed, reports: [], signals: [] }), /No reports for this symbol/);
});

test("the client explains failed HTTP, checkpoints and invalid feeds without dumping response bodies", async () => {
  await assert.rejects(
    readFeed({ fetcher: async () => new Response("restricted", { status: 403 }) }),
    /HTTP 403/,
  );
  await assert.rejects(
    readFeed({
      fetcher: async () =>
        new Response("<html>checkpoint</html>", { headers: { "content-type": "text/html" } }),
    }),
    /Expected a JSON feed/,
  );
  await assert.rejects(
    readFeed({ fetcher: async () => Response.json({ wrong: true }) }),
    /does not match the core schema/,
  );
  await assert.rejects(readFeed({ symbol: "invalid ticker" }), /company ticker/);
});
