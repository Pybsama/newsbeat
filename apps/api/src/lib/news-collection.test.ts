import assert from "node:assert/strict";
import { test } from "node:test";
import { STOCKS } from "@rarebird/contracts";
import { collectMinuteNews, collectNews, newsPlan } from "./providers.js";
import { priceTargets, sessionMinute } from "./early-prices.js";
import { emptyMemory } from "./memory.js";
import { EDGAR_SOURCE, EDGAR_URL } from "./providers/edgar.js";
import {
  companySearchTerm,
  deduplicate,
  developing,
  makeReport,
  mappingId,
  screenPriorReports,
} from "./matching.js";

const now = Date.parse("2026-12-29T22:00:00Z");
const emptyResponse = (url: string) =>
  new Response(url === EDGAR_URL ? "<feed></feed>" : "<rss><channel></channel></rss>");

test("09:00 to 10:00 ET alternates filings and news without dropping broader companies", async () => {
  for (const open of ["2027-01-04T14:30Z", "2027-07-06T13:30Z"]) {
    const start = Date.parse(open);
    const names = new Set<string>();
    const normal = new Set<string>();
    const active = new Set<string>();
    let checks = 0;
    let filings = 0,
      issuers = 0;
    const feeds: string[] = [];
    for (let i = -120; i < 180; i++) {
      let link = "";
      const result = await collectMinuteNews(start + i * 60_000, async (input) => {
        link = String(input);
        checks++;
        return emptyResponse(link);
      });
      assert.equal(result.source_checks, 1);
      assert.equal(result.sources_ok, 1);
      if (i === 31) assert.match(link, /cnbc\.com|dowjones\.io/);
      if (i < 0) assert.equal(sessionMinute(start + i * 60_000), -1);
      if (i < 120) {
        if (link === EDGAR_URL) filings++;
        else if (new URL(link).searchParams.get("q")?.startsWith("when:5h")) issuers++;
        else if (!link.includes("news.google.com")) feeds.push(link);
      }
      if (i >= -30 && i < 30) {
        if (i % 2 !== 0) assert.equal(link, EDGAR_URL);
        else assert.match(link, /^https:\/\/news\.google\.com/);
      }
      const query = new URL(link).searchParams.get("q");
      if (query) {
        const terms = [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
        assert.ok(terms.length <= 28);
        for (const term of terms) {
          names.add(term);
          if (query.startsWith("when:5h")) normal.add(term);
          if (i >= 0 && i < 8) active.add(term);
        }
      }
    }
    assert.equal(checks, 300);
    assert.equal(filings, 64);
    assert.equal(issuers, 48);
    assert.equal(feeds.length, 8);
    assert.equal(new Set(feeds).size, 2);
    for (let i = 1; i < feeds.length; i++) assert.notEqual(feeds[i], feeds[i - 1]);
    for (const stock of STOCKS) assert.ok(names.has(companySearchTerm(stock.label)), stock.label);
    assert.equal(normal.size, new Set(STOCKS.map((s) => s.label)).size - 32);
    for (const term of [1, 2].flatMap((n) => newsPlan(n).searches[1]!.keywords))
      assert.ok(active.has(term), term);
  }
});

test("spare search terms cover all 24 rotating catalysts within twelve minutes", async () => {
  const seen = new Set<string>();
  for (let i = 0; i < 12; i += 2) {
    await collectMinuteNews(now + i * 60_000, async (input) => {
      const query = new URL(String(input)).searchParams.get("q")!;
      for (const match of query.matchAll(/"([^"]+)"/g)) seen.add(match[1]!);
      return emptyResponse(String(input));
    });
  }
  for (const term of [
    ...[0, 1, 2].flatMap((n) => newsPlan(n).searches[0]!.keywords),
    "lowers outlook",
    "discloses material",
    "cuts outlook",
    "breach exposed",
    "lawsuit alleges",
    "raises outlook",
    "reports results",
    "primary endpoint",
  ]) {
    if (term !== "NASDAQ" && term !== "NYSE") assert.ok(seen.has(term), term);
  }
});

test("SEC has a bounded 12-second window and a single attempt", async (t) => {
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  let calls = 0;
  const result = await collectMinuteNews(now + 60_000, async (url, init) => {
    calls++;
    assert.equal(String(url), EDGAR_URL);
    assert.ok(init?.signal);
    throw new DOMException("timeout", "TimeoutError");
  });
  assert.deepEqual(deadlines, [45_000, 12_000]);
  assert.equal(calls, 1);
  assert.deepEqual(result.source_failure, { source: "sec", reason: "timeout" });
});

test("single-source failures retain safe diagnostics without retrying or hiding bugs", async () => {
  for (const [minute, fetcher, expected] of [
    [
      0,
      () => new Response("private", { status: 429 }),
      { source: "google", reason: "http", http_status: 429 },
    ],
    [
      27,
      () => new Response("<html>challenge</html>"),
      { source: "publisher", reason: "invalid_feed" },
    ],
    [
      1,
      () => new Response("x", { headers: { "content-length": "2000001" } }),
      { source: "sec", reason: "oversized" },
    ],
    [
      0,
      () => {
        throw new TypeError("fetch failed");
      },
      { source: "google", reason: "network" },
    ],
    [
      1,
      () => {
        throw new Error("unexpected bug");
      },
      undefined,
    ],
  ] as const) {
    let calls = 0;
    const result = await collectMinuteNews(now + minute * 60_000, async () => {
      calls++;
      return fetcher();
    });
    assert.equal(calls, 1);
    assert.equal(result.sources_ok, 0);
    assert.deepEqual(result.source_failure, expected);
    assert.doesNotMatch(JSON.stringify(result), /private|unexpected bug/);
  }
});

test("a closed session keeps its regular issuer check and does not displace a publisher", async () => {
  for (const date of ["2027-01-01", "2027-01-02"]) {
    const calls: string[] = [];
    for (const clock of ["14:33", "14:57", "15:01"]) {
      await collectMinuteNews(Date.parse(date + "T" + clock + ":10Z"), async (input) => {
        calls.push(String(input));
        return emptyResponse(String(input));
      });
    }
    assert.match(new URL(calls[0]!).searchParams.get("q")!, /^when:5h /);
    assert.match(calls[1]!, /cnbc\.com|dowjones\.io/);
    assert.equal(calls[2], EDGAR_URL);
  }
});

test("a filing arriving just after the opening check reaches the price queue before two minutes", async () => {
  const start = Date.parse("2027-01-04T14:31:10Z");
  const accession = "0001628280-26-081411";
  const url =
    "https://www.sec.gov/Archives/edgar/data/1069183/000162828026081411/" +
    accession +
    "-index.htm";
  const published = new Date(start + 1000).toISOString();
  const entry = `<entry><title>8-K - AXON ENTERPRISE, INC. (0001069183) (Filer)</title>
      <link rel="alternate" href="${url}"/><updated>${published}</updated>
      <id>urn:tag:sec.gov,2008:accession-number=${accession}</id></entry>`;
  const at = start + 120_000;
  const result = await collectMinuteNews(at, async (input) =>
    String(input) === EDGAR_URL
      ? new Response("<feed>" + entry + "</feed>")
      : emptyResponse(String(input)),
  );
  const preOpen = at - 30 * 60_000;
  const preResult = await collectMinuteNews(preOpen, async (input) =>
    String(input) === EDGAR_URL
      ? new Response(
          "<feed>" +
            entry.replace(published, new Date(preOpen - 119_000).toISOString()) +
            "</feed>",
        )
      : emptyResponse(String(input)),
  );
  assert.equal(
    Date.parse(preResult.reports[0]!.first_seen_at) -
      Date.parse(preResult.reports[0]!.published_at),
    119_000,
  );
  assert.equal(sessionMinute(preOpen), -1);
  const report = result.reports[0]!;
  assert.equal(report?.published_at, published);
  assert.equal(Date.parse(report.first_seen_at) - Date.parse(report.published_at), 119000);
  assert.deepEqual(priceTargets({ ...emptyMemory(), reports: result.reports }, at).symbols, [
    "AXON",
  ]);
});

test("actionable results, outlook and disclosures survive the Google filter without accepting recaps or promos", async () => {
  const titles = [
    "Intel lowers outlook for the second half",
    "Cisco reports Q3 results",
    "Nvidia reports a $4 billion loss in second quarter",
    "Amazon discloses material weakness in internal controls",
    "Why Cisco reports Q3 results early?",
    "Promo code for Intel lowers outlook on laptop prices",
  ];
  const result = await collectMinuteNews(now, async () => {
    const body = titles
      .map(
        (title, i) =>
          `<item><title>${title}</title><link>https://example.test/${i}</link><source>Wire</source><pubDate>${new Date(now - 73_000).toUTCString()}</pubDate></item>`,
      )
      .join("");
    return new Response("<rss><channel>" + body + "</channel></rss>");
  });
  assert.deepEqual(new Set(result.reports.map((r) => r.title)), new Set(titles.slice(0, 4)));
  assert.deepEqual(
    priceTargets({ ...emptyMemory(), reports: result.reports }, now).symbols.sort(),
    ["AMZN", "CSCO", "INTC", "NVDA"],
  );
});

test("one request a minute covers urgent terms every two minutes and preserves issuer coverage", async () => {
  const names = new Set<string>();
  const publishers = new Set<string>();
  const frequent = new Set([1, 2].flatMap((round) => newsPlan(round).searches[1]!.keywords));
  const recent = new Set<string>();
  const calls: string[] = [];
  let lastFiling = -1;
  for (let i = 0; i < 270; i++) {
    const minute = now + i * 60_000;
    const result = await collectMinuteNews(minute, async (input) => {
      const url = new URL(String(input));
      calls.push(url.href);
      if (url.href === EDGAR_URL) return new Response("<feed></feed>");
      return new Response("<rss><channel></channel></rss>");
    });
    assert.equal(calls.length, i + 1);
    assert.equal(result.source_checks, 1);
    assert.equal(result.sources_ok, 1);
    assert.deepEqual(result.quotes, []);
    const url = new URL(calls[i]!);
    const slot = i % 30;
    if (slot % 4 === 1) {
      assert.equal(url.href, EDGAR_URL);
      assert.ok(i - lastFiling <= 4);
      lastFiling = i;
      continue;
    }
    if (slot === 27) {
      assert.match(url.hostname, /^(www\.cnbc\.com|feeds\.content\.dowjones\.io)$/);
      publishers.add(url.href);
      continue;
    }
    assert.equal(url.hostname, "news.google.com");
    const query = url.searchParams.get("q")!;
    const terms = [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    assert.ok(terms.length <= 28);
    if (slot % 2 === 0) {
      assert.match(query, /^when:1h /);
      for (const phrase of [
        "raises guidance",
        "recall",
        "recalls",
        "data breach",
        "FDA approves",
        "withdraws guidance",
        "merger agreement",
        "wins approval",
        "FCC approval",
        "regulators expand",
      ])
        assert.ok(terms.includes(phrase), phrase);
      for (const term of terms.filter((name) => frequent.has(name))) {
        recent.add(term);
        names.add(term);
      }
      if (i % 16 === 14) {
        assert.deepEqual(recent, frequent);
        recent.clear();
      }
    } else {
      assert.match(query, /^when:5h /);
      assert.equal(terms.length, 28);
      for (const term of terms) names.add(term);
    }
  }
  assert.equal(publishers.size, 2);
  assert.deepEqual(names, new Set(STOCKS.map((s) => companySearchTerm(s.label))));
});

test("a developing issuer outside the frequent list gets two-minute follow-ups, then expires", async () => {
  const checked = now + 10_000;
  const prior = makeReport(
    "Cisco recalls routers after a safety review",
    "https://example.test/first",
    "Wire",
    new Date(checked - 60_000).toISOString(),
    checked,
  )!;
  const at = checked + 120_000;
  const published = checked + 1000;
  const queries: string[] = [];
  const request: typeof fetch = async (input) => {
    const query = new URL(String(input)).searchParams.get("q")!;
    queries.push(query);
    const news = query.includes('"Cisco"')
      ? `<item><title>Cisco suspends production at its second plant</title><link>https://example.test/update</link><source>Wire</source><pubDate>${new Date(published).toUTCString()}</pubDate></item>`
      : "";
    return new Response("<rss><channel>" + news + "</channel></rss>");
  };
  const batch = await collectMinuteNews(at, request, [prior]);
  assert.equal(batch.reports.length, 1);
  const story = batch.reports[0]!;
  assert.equal(Date.parse(story.first_seen_at) - Date.parse(story.published_at), 119_000);
  const repeat = await collectMinuteNews(at + 120_000, request, [story, prior]);
  assert.equal(repeat.reports.length, 1);
  assert.equal(deduplicate(batch.reports, repeat.reports)[0]!.first_seen_at, story.first_seen_at);
  assert.equal(queries[1]!.split('"Cisco"').length, 2);
  await collectMinuteNews(checked + 3600_000, request, [prior]);
  await collectMinuteNews(at, request, [
    { ...prior, title: "Why Cisco shares jumped after a recall" },
  ]);
  assert.doesNotMatch(queries[2]!, /"Cisco"/);
  assert.doesNotMatch(queries[3]!, /"Cisco"/);
});

test("spare search slots follow multiple publishers without promoting recaps to price checks", async () => {
  const title = "Cisco presents its new networking software at industry conference";
  const first = makeReport(
    title,
    "https://example.test/one",
    "Wire",
    new Date(now - 60_000).toISOString(),
    now,
  )!;
  const second = makeReport(
    "Cisco shares a timeline for its next software release",
    "https://example.test/two",
    "Journal",
    new Date(now - 120_000).toISOString(),
    now,
  )!;
  const queryFor = async (rows: (typeof first)[]) => {
    let query = "";
    await collectMinuteNews(
      now,
      async (input) => {
        query = new URL(String(input)).searchParams.get("q")!;
        return new Response("<rss><channel></channel></rss>");
      },
      rows,
    );
    return query;
  };
  assert.doesNotMatch(await queryFor([first, { ...second, source: first.source }]), /"Cisco"/);
  assert.match(await queryFor([first, second]), /"Cisco"/);
  assert.deepEqual(priceTargets({ ...emptyMemory(), reports: [first, second] }, now).symbols, []);
  const leads = ["IBM", "AMD", "Qualcomm"].map((name, i) =>
    makeReport(
      name + " raises guidance for the current year",
      "https://example.test/" + i,
      "Wire",
      new Date(now - 150_000 - i * 1000).toISOString(),
      now,
    )!,
  );
  const overlap = makeReport(
    "Google raises guidance following strong demand",
    "https://example.test/overlap",
    "Wire",
    new Date(now - 10_000).toISOString(),
    now,
  )!;
  // This minute already includes Google. It must not consume one of the three follow-ups.
  assert.match(await queryFor([]), /"Google"/);
  const full = await queryFor([overlap, first, second, ...leads]);
  assert.doesNotMatch(full, /"Cisco"/);
  for (const name of ["IBM", "Advanced Micro Devices", "Qualcomm"])
    assert.ok(full.includes('"' + name + '"'), name);
  assert.ok([...full.matchAll(/"([^"]+)"/g)].length <= 28);
});

test("a newly indexed recall enters the price queue on the next event search", async () => {
  const title = "Amazon recalls thousands of children’s clogs due to choking hazard";
  const published = Date.parse("2027-01-01T13:16:34Z");
  const checked = Date.parse("2027-01-01T13:18:10Z");
  const result = await collectMinuteNews(checked, async (input) => {
    const query = new URL(String(input)).searchParams.get("q")!;
    const item = query.includes('"recalls"')
      ? `<item><title>${title}</title><link>https://example.test/recall</link><source>Wire</source><pubDate>${new Date(published).toUTCString()}</pubDate></item>`
      : "";
    return new Response("<rss><channel>" + item + "</channel></rss>");
  });
  assert.equal(result.source_checks, 1);
  assert.equal(result.reports.length, 1);
  const report = result.reports[0]!;
  assert.equal(report.published_at, new Date(published).toISOString());
  assert.equal(report.first_seen_at, new Date(checked).toISOString());
  const memory = { ...emptyMemory(), reports: result.reports };
  const targets = priceTargets(memory, checked);
  assert.deepEqual(targets.symbols, ["AMZN"]);
  assert.equal(targets.jobs[0]?.ready, false);
  assert.equal(priceTargets(memory, checked + 120_000).jobs[0]?.ready, true);
  assert.deepEqual(priceTargets(memory, published + 3600_000).symbols, []);
});

test("a failed minute is not retried and does not displace the next source", async () => {
  const urls: string[] = [];
  const request: typeof fetch = async (input) => {
    urls.push(String(input));
    if (String(input) === EDGAR_URL) return new Response("limited", { status: 429 });
    const date = new Date(now + 60_000).toUTCString();
    return new Response(
      `<rss><channel><item><title>Tesla announces a battery recall</title><link>https://example.test/recall</link><source>Wire</source><pubDate>${date}</pubDate></item></channel></rss>`,
    );
  };
  const failed = await collectMinuteNews(now + 60_000, request);
  assert.deepEqual(urls, [EDGAR_URL]);
  assert.equal(failed.sources_ok, 0);
  assert.equal(failed.notes.length, 1);
  const next = await collectMinuteNews(now + 120_000, request);
  assert.equal(urls.length, 2);
  assert.equal(next.sources_ok, 1);
  assert.deepEqual(
    next.reports.map((r) => r.title),
    ["Tesla announces a battery recall"],
  );
  assert.equal(next.reports[0]?.first_seen_at, new Date(now + 120_000).toISOString());
});

test("27 checks cover every company search term from every starting phase", () => {
  const aliases = new Set([
    "Dave Inc",
    "Waters Corporation",
    "Cummins Inc",
    "Spire Inc",
    "onsemi",
    "Dow Inc",
    "Visa Inc",
    "Reliance Steel",
    "Nasdaq Inc",
    "APi Group",
    "Employers Holdings",
    "Northern Trust",
    "CooperCompanies",
    "Crown Holdings",
    "Dana Incorporated",
    "City Holding Company",
    "Ball Corporation",
    "Box Inc",
    "Carnival Corp",
    "Gap Inc",
    "Match Group",
    "Post Holdings",
    "Snap Inc",
    "Hub Group",
    "Booking Holdings",
    "BILL Holdings",
    "Target Corp",
    "Block Inc",
    "Fox Corp",
  ]);
  const searchable = new Set([...STOCKS.flatMap((s) => [s.label, ...s.keywords]), ...aliases]);
  for (const start of [0, 1, 2, 26, 513]) {
    const names = new Set<string>();
    for (let round = start; round < start + 27; round++) {
      const plan = newsPlan(round);
      const group = plan.searches.slice(1).flatMap((q) => q.keywords);
      assert.equal(new Set(group).size, plan.publisher ? 56 : 72);
      assert.equal(plan.searches.length + Number(!!plan.publisher) + 1, 5);
      assert.ok(plan.searches[0]!.keywords.includes("SEC filing"));
      for (const term of group) {
        assert.ok(searchable.has(term), term);
        names.add(term);
      }
    }
    for (const label of [
      "Dave",
      "Waters",
      "Williams",
      "Cummins",
      "Spire",
      "APi",
      "Employers",
      "Northern",
      "Cooper",
      "Snap",
      "Crown",
      "Gap",
      "Box",
      "Carnival",
    ])
      assert.ok(!names.has(label), label);
    assert.equal(names.size, new Set(STOCKS.map((s) => s.label)).size);
  }
  assert.notEqual(newsPlan(3).publisher!.url, newsPlan(0).publisher!.url);
  assert.equal(newsPlan(6).publisher!.url, newsPlan(0).publisher!.url);
});

test("each half hour separates fast-moving issuers from the longer rotation and keeps event coverage", () => {
  for (const start of [0, 1, 2, 26, 513]) {
    const frequent = new Set<string>(),
      regular = new Set<string>();
    let exchanges = 0;
    for (let i = 0; i < 3; i++) {
      const { searches, publisher } = newsPlan(start + i);
      const [market, ...issuers] = searches;
      assert.equal(market!.hours, 1);
      for (const phrase of [
        "raises guidance",
        "cuts guidance",
        "FDA approval",
        "agrees to acquire",
        "wins contract",
      ])
        assert.ok(market!.keywords.includes(phrase), phrase);
      if (market!.keywords.includes("NYSE")) exchanges++;
      assert.equal(issuers.filter((q) => q.hours === 1).length, publisher ? 0 : 1);
      for (const { keywords, hours } of issuers) {
        assert.equal(keywords.length, hours === 1 ? 16 : 28);
        for (const term of keywords) (hours === 1 ? frequent : regular).add(term);
      }
    }
    assert.equal(exchanges, 1);
    assert.equal(frequent.size, 32);
    assert.equal(regular.size, 168);
    for (const name of ["Google", "Ford Motor", "Tesla", "NVIDIA"])
      assert.ok(frequent.has(name), name);
    for (const name of frequent) assert.ok(!regular.has(name), name);
  }
});

test("older reports only fill gaps for less frequent issuers with concrete developments", async () => {
  const calls: string[] = [];
  const result = await collectNews(1, now, async (input) => {
    const url = new URL(String(input)),
      query = url.searchParams.get("q");
    if (!query) return new Response("<feed></feed>");
    calls.push(query);
    const item = (title: string, mins: number) =>
      `<item><title>${title}</title><link>https://example.test/${mins}</link><source>Wire</source><pubDate>${new Date(now - mins * 60_000).toUTCString()}</pubDate></item>`;
    const items = query.startsWith("when:1h")
      ? [
          item("Boston Scientific announces approval", 5),
          item("Chipotle announces an agreement", 65),
        ]
      : [
          item("Insulet announces a supply agreement", 270),
          item("Intel reports earnings", 190),
          item("Boeing announces a contract", 300),
          item("Insulet plans new factory", 245),
          item("Insulet reports quarterly results", 300),
        ];
    return new Response("<rss><channel>" + items.join("") + "</channel></rss>");
  });
  assert.equal(calls.filter((q) => q.startsWith("when:1h")).length, 2);
  assert.equal(calls.filter((q) => q.startsWith("when:5h")).length, 2);
  assert.ok(calls.some((q) => q.startsWith("when:1h") && q.includes('"Tesla"')));
  assert.ok(!calls.some((q) => q.startsWith("when:5h") && q.includes('"Tesla"')));
  assert.deepEqual(
    result.reports.map((r) => r.title),
    ["Boston Scientific announces approval", "Insulet announces a supply agreement"],
  );
  assert.equal(result.reports[1]?.published_at, new Date(now - 270 * 60_000).toISOString());
});

test("one failed source keeps other reports and never triggers retries or an extra request", async () => {
  const requests: string[] = [];
  const item = (title: string, age = 30000) =>
    `<item><title>${title}</title><link>https://example.test/a</link><source>Wire</source><pubDate>${new Date(now - age).toUTCString()}</pubDate></item>`;
  const result = await collectNews(0, now, async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url === EDGAR_URL) {
      assert.match(new Headers(init?.headers).get("User-Agent") ?? "", /Newsbeat.*@/);
      return new Response("limited", { status: 429 });
    }
    const items = url.includes("news.google.com")
      ? [
          item("Tesla announces a battery recall"),
          item("Google confirms cyberattack on a model"),
          item("Best deals on Amazon for the holiday"),
          item("Walmart launches a pilot program", 3 * 3600_000),
          item("Tesla wins a new fleet contract", -1000),
          item("Tesla stock price today after technical analysis"),
        ].join("")
      : "";
    return new Response("<rss><channel>" + items + "</channel></rss>");
  });
  assert.equal(requests.length, 5);
  assert.equal(result.source_checks, 5);
  assert.equal(result.sources_ok, 4);
  assert.equal(result.notes.length, 1);
  assert.ok(requests.includes(newsPlan(0).publisher!.url));
  assert.deepEqual(result.quotes, []);
  assert.deepEqual(result.reports.map((r) => r.title).sort(), [
    "Google confirms cyberattack on a model",
    "Tesla announces a battery recall",
  ]);
  assert.ok(result.reports.every(developing));
});

test("SEC reports key by accession, match verified issuers only and survive import", () => {
  const title = "AXON ENTERPRISE, INC. · Form 8-K · 8.01 Other events";
  const filing = (n: string) =>
    makeReport(
      title,
      "https://www.sec.gov/Archives/edgar/data/1069183/00016282802608141" +
        n +
        "/0001628280-26-08141" +
        n +
        "-index.htm",
      EDGAR_SOURCE,
      new Date(now - 30000).toISOString(),
      now,
    )!;
  const a = filing("1"),
    b = filing("2");
  assert.deepEqual(a.candidates, [STOCKS.find((s) => s.ticker === "AXON")!.beat_id]);
  assert.ok(developing(a));
  assert.notEqual(a.id, b.id);
  assert.notEqual(mappingId(a, a.candidates[0]!), mappingId(b, b.candidates[0]!));
  assert.equal(deduplicate([a], [a, b]).length, 2);
  assert.equal(
    makeReport(
      "Tesla announces earnings",
      "https://example.test/a",
      EDGAR_SOURCE,
      a.published_at,
      now,
    ),
    null,
  );
});

test("wire bylines collapse and original issuer context survives business filtering", () => {
  const title = "Google confirms cyberattack on internal systems";
  const report = (headline: string) =>
    makeReport(headline, "https://example.test/x", "Wire", new Date(now - 1000).toISOString(), now);
  const a = report(title)!;
  const b = report(title + " By Reuters")!;
  assert.equal(deduplicate([a], [b]).length, 1);
  assert.equal(report("An issuer cancels shares in a second block buyback"), null);
  for (const [headline, symbol] of [
    ["BSX Recalls Medical Devices", "BSX"],
    ["BILL Holdings sets a merger vote", "BILL"],
  ])
    assert.deepEqual(report(headline!)?.candidates, [
      STOCKS.find((s) => s.ticker === symbol)!.beat_id,
    ]);
});

test("publication removes old unscored mistakes and preserves identity, discovery and scored evidence", () => {
  const base = makeReport(
    "Microsoft announces earnings",
    "https://example.test/a",
    "Wire",
    new Date(now - 60000).toISOString(),
    now,
  )!;
  const visa = STOCKS.find((s) => s.ticker === "V")!.beat_id;
  const immigration = { ...base, title: "New visa restrictions for travelers", candidates: [visa] };
  const split = {
    ...base,
    title: "Microsoft faces student visa restrictions",
    candidates: [...base.candidates, visa],
  };
  const judged = {
    ...immigration,
    scores: {
      [visa]: {
        identity: 0.1,
        materiality: 0.3,
        relevance: 0.1,
        novelty: 0.2,
        favorable: 0,
        adverse: 0,
        scored_at: base.first_seen_at,
        model: "test",
        sequence: 1,
        request_hash: "test",
      },
    },
  };
  const api = STOCKS.find((s) => s.ticker === "APG")!.beat_id;
  const mixed = {
    ...base,
    title: "Microsoft updates its Windows API",
    candidates: [...base.candidates, api],
  };
  const acronym = { ...base, title: "New API launches for developers", candidates: [api] };
  const filing = { ...acronym, source: EDGAR_SOURCE };
  assert.deepEqual(screenPriorReports([base, immigration, split, judged, mixed, acronym, filing]), [
    base,
    { ...split, candidates: base.candidates },
    judged,
    { ...mixed, candidates: base.candidates },
    filing,
  ]);
});

test("publication repairs a partially matched comparison without changing its identity", () => {
  const full = makeReport(
    "Nvidia vs. AMD: earnings comparison",
    "https://example.test/compare",
    "Wire",
    new Date(now - 60000).toISOString(),
    now,
  )!;
  assert.equal(full.candidates.length, 2);
  const old = { ...full, candidates: full.candidates.slice(0, 1) };
  const deal = { ...old, title: "Laptop at a record low price in the latest Amazon deal" };
  assert.deepEqual(screenPriorReports([old, deal]), [full]);
  assert.deepEqual(screenPriorReports([full]), [full]);
});
