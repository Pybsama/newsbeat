import { NEWS_INTERVAL_MS, STOCKS, type Quote, type Report } from "@rarebird/contracts";
import { developingNews, eligibleMatch } from "./stories.js";
import { EARLY_WINDOW, tradingDayMinute } from "./early-prices.js";
import { boundedFetch } from "./bounded-fetch.js";
import { iso, type Memory } from "./memory.js";
import {
  companySearchTerm,
  makeReport,
  deduplicate,
  developing,
  eligibleForScoring,
  isCompanyNews,
} from "./matching.js";
import { searchGoogleNews } from "./providers/googlenews.js";
import { EDGAR_URL, parseFilings } from "./providers/edgar.js";
import { assertFeedXml, parseFeed } from "./providers/rss.js";

type SourceFailure = {
  source: "sec" | "google" | "publisher";
  reason: "timeout" | "network" | "http" | "invalid_feed" | "oversized";
  http_status?: number;
};

export type Collection = {
  source_failure?: SourceFailure;
  reports: Report[];
  quotes: Quote[];
  source_checks: number;
  sources_ok: number;
  notes: string[];
};
const MARKET_FEEDS = [
  { publisher: "CNBC Markets", url: "https://www.cnbc.com/id/10000664/device/rss/rss.html" },
  { publisher: "MarketWatch", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
];
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const object = (v: unknown): Record<string, any> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
const timely = (value: unknown, now: number): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) <= now;
export function parseStockSnapshot(
  data: unknown,
  stocks: typeof STOCKS,
  now: number,
  feed: "iex" | "sip",
): Quote[] {
  const rows = object(data);
  return stocks.flatMap((stock) => {
    const row = object(rows[stock.ticker]);
    const prices = (
      [
        ["latestTrade", "p", "trade"],
        ["minuteBar", "c", "minute_close"],
        ["dailyBar", "c", "daily_close"],
      ] as const
    )
      .flatMap(([field, key, kind]) => {
        const part = object(row[field]);
        return number(part[key]) && part[key] > 0 && timely(part.t, now)
          ? [{ price: part[key] as number, observed_at: part.t as string, kind }]
          : [];
      })
      .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at));
    const price = prices[0];
    if (!price) return [];
    const prior = object(row.prevDailyBar);
    const close =
      number(prior.c) &&
      prior.c > 0 &&
      timely(prior.t, now) &&
      Date.parse(prior.t) < Date.parse(price.observed_at)
        ? prior.c
        : null;
    return [
      {
        beat_id: stock.beat_id,
        symbol: stock.ticker,
        ...price,
        collected_at: iso(now),
        provider: "alpaca" as const,
        source_url: "https://alpaca.markets/data",
        feed,
        prior_close: close,
        change_percent: close ? (price.price / close - 1) * 100 : null,
      },
    ];
  });
}
// Different share classes can share the same search term.
const labels = new Map(STOCKS.map((s) => [s.ticker, s.label]));
const frequent = [
  "GOOGL",
  "BA",
  "NVDA",
  "UNH",
  "AMZN",
  "TSLA",
  "LLY",
  "JPM",
  "MSFT",
  "WMT",
  "XOM",
  "PFE",
  "AAPL",
  "GS",
  "F",
  "META",
  "AVGO",
  "NVO",
  "CVX",
  "DIS",
  "TSM",
  "V",
  "HD",
  "MRNA",
  "ORCL",
  "MRK",
  "PLTR",
  "BAC",
  "INTC",
  "DAL",
  "COST",
  "CRM",
].flatMap((ticker) => labels.get(ticker) ?? []);
const companies = [...new Set(labels.values())].filter((name) => !frequent.includes(name));
function rotate(names: string[], round: number, size: number) {
  return Array.from({ length: size }, (_, i) => names[(round * size + i) % names.length]!);
}
// Check urgent catalysts on every event search. Most searches omit the generic
// NYSE/NASDAQ terms that also match recaps.
const recurringEvents = [
  "SEC filing",
  "raises guidance",
  "cuts guidance",
  "agrees to acquire",
  "FDA approval",
  "wins contract",
  "wins approval",
  "FCC approval",
  "FDA approves",
  "recall",
  "recalls",
  "data breach",
  "withdraws guidance",
  "merger agreement",
];
const eventTerms = [
  [
    "NYSE",
    "NASDAQ",
    "appoints CEO",
    "quarterly results",
    "announces offering",
    "announces buyback",
  ],
  [
    "clinical trial",
    "launches investigation",
    "files for bankruptcy",
    "suspends production",
    "settles lawsuit",
    "awarded contract",
  ],
  [
    "announces acquisition",
    "in talks to acquire",
    "supply agreement",
    "announces partnership",
    "raises dividend",
    "cuts jobs",
  ],
];
const companyTerms = (names: string[]) => names.map(companySearchTerm);
const regularIds = new Set(STOCKS.filter((s) => !frequent.includes(s.label)).map((s) => s.beat_id));

const eventSearch = (round: number) => ({
  keywords: [...recurringEvents, ...eventTerms[round % eventTerms.length]!],
  hours: 1,
});
const issuerSearch = (group: number) => ({
  keywords: companyTerms(rotate(companies, group, 28)),
  hours: 5,
});

function rotatingSource(round: number) {
  const phase = round % 3;
  const publisher = phase === 0 ? MARKET_FEEDS[Math.floor(round / 3) % MARKET_FEEDS.length]! : null;
  // Keep the 32 busiest names out of five-hour result sets, where they
  // compete with smaller issuers. The operator batch alternates groups.
  const searches = publisher
    ? []
    : [{ keywords: companyTerms(rotate(frequent, phase - 1, 16)), hours: 1 }];
  return { searches, publisher };
}

export function newsPlan(round: number) {
  const { searches, publisher } = rotatingSource(round);
  return {
    searches: [
      eventSearch(round),
      ...searches,
      issuerSearch(2 * round),
      issuerSearch(2 * round + 1),
    ],
    publisher,
  };
}

const issuerLabels = new Map(STOCKS.map((s) => [s.beat_id, s.label]));
// The snapshot is already grouped and newest first. Only use catalog terms,
// never arbitrary text from a headline. No extra reads or model requests.
function followUps(reports: readonly Report[], now: number, scheduled: string[]) {
  const leads = new Set<string>();
  const firstSource = new Map<string, string>();
  const active = new Set<string>();
  for (const report of reports) {
    const age = now - Date.parse(report.published_at);
    if (
      age < 0 ||
      age >= EARLY_WINDOW ||
      Date.parse(report.first_seen_at) > now ||
      !eligibleForScoring(report, now)
    )
      continue;
    const lead = developingNews(report, now);
    const source = report.source.trim().toLowerCase();
    for (const id of report.candidates) {
      const name = issuerLabels.get(id);
      if (!name || scheduled.includes(name) || !eligibleMatch(report, id)) continue;
      if (lead) leads.add(name);
      if (leads.size === 3) return [...leads];
      // Distinct grouped stories from different publishers can fill spare
      // slots. This expands discovery only, never price or AI eligibility.
      if (!firstSource.has(name)) firstSource.set(name, source);
      else if (firstSource.get(name) !== source) active.add(name);
    }
  }
  return [...new Set([...leads, ...active])].slice(0, 3);
}

// Spend spare query terms on concrete actions instead of exchange tags.
const catalysts = [
  "lowers outlook",
  "discloses material",
  "quarterly results",
  "cuts outlook",
  "breach exposed",
  "lawsuit alleges",
  "raises outlook",
  "reports results",
  ...eventTerms.flat().filter((term) => !["NYSE", "NASDAQ", "quarterly results"].includes(term)),
  "primary endpoint",
];

// 07:30–11:30 ET has 48 broad issuer searches. Each of the six half-hours
// flanking 09:00–10:00 carries eight instead of six to free up the open.
const extraIssuerSlots = [3, 7, 9, 13, 15, 19, 21, 25];
const filingPlan = { searches: [], publisher: null, edgar: true };
function publisherPlan(cycle: number) {
  return { searches: [], publisher: MARKET_FEEDS[cycle % MARKET_FEEDS.length]!, edgar: false };
}

// A single public request per UTC minute. Absolute slots keep a late or missed
// run from delaying other sources. Even minutes always check urgent catalysts.
function minutePlan(now: number, reports: readonly Report[]) {
  const minute = Math.floor(now / NEWS_INTERVAL_MS);
  const cycle = Math.floor(minute / 30);
  const slot = minute % 30;
  if (slot % 2 === 0) {
    const round = minute / 2;
    const names = rotate(frequent, round, 8);
    const issuers = companyTerms([...names, ...followUps(reports, now, names)]);
    const keywords = [...recurringEvents, "regulators expand", ...issuers];
    // Two terms always fit, up to five when follow-up slots are free.
    keywords.push(...rotate(catalysts, round, 2));
    // Use spare slots for the opposite half of the 24-term rotation.
    for (const term of [...rotate(catalysts, round + 6, 2), ...catalysts]) {
      if (keywords.length >= 28) break;
      if (!keywords.includes(term)) keywords.push(term);
    }
    return { searches: [{ keywords, hours: 1 }], publisher: null, edgar: false };
  }
  const block = Math.floor((tradingDayMinute(now) - 450) / 30);
  if (block === 3 || block === 4) return filingPlan;
  if (block >= 0 && block < 8) {
    // Keep alternating publishers. Move 08:57 to 08:31, 09:27 to 08:57,
    // and 09:57 to 10:01, leaving every odd opening minute for filings.
    if (slot === 1 && block === 2) return publisherPlan(cycle);
    if (slot === 1 && block === 5) return publisherPlan(cycle - 1);
    if (slot === 27) return publisherPlan(block === 2 ? cycle + 1 : cycle);
    const index = extraIssuerSlots.indexOf(slot);
    if (index < 0) return filingPlan;
    const previousBlocks = block < 3 ? block : block - 2;
    const group = 6 * (cycle - block) + 8 * previousBlocks + index;
    return { searches: [issuerSearch(group)], publisher: null, edgar: false };
  }
  if (slot % 4 === 1) return filingPlan;
  if (slot === 27) return publisherPlan(cycle);
  const group = 6 * cycle + Math.floor(slot / 4);
  return { searches: [issuerSearch(group)], publisher: null, edgar: false };
}

export function collectMinuteNews(
  now: number,
  fetcher: typeof fetch = fetch,
  reports: readonly Report[] = [],
): Promise<Collection> {
  return collectPlan(minutePlan(now, reports), now, fetcher);
}

// Public feeds only, even when stock provider credentials exist.
export async function collectNews(
  round: number,
  now: number,
  fetcher: typeof fetch = fetch,
): Promise<Collection> {
  return collectPlan({ ...newsPlan(round), edgar: true }, now, fetcher);
}

async function collectPlan(
  { searches, publisher, edgar }: ReturnType<typeof newsPlan> & { edgar: boolean },
  now: number,
  fetcher: typeof fetch,
): Promise<Collection> {
  const bounded = boundedFetch(fetcher, AbortSignal.timeout(45_000));
  const source = edgar ? "sec" : publisher ? "publisher" : "google";
  // Capture only known transport failures before the Google adapter wraps
  // errors. Never propagate response bodies, provider URLs or arbitrary errors.
  let failure: SourceFailure | undefined;
  const request: typeof fetch = async (input, init) => {
    try {
      const response = await bounded(input, init);
      if (!response.ok) failure = { source, reason: "http", http_status: response.status };
      return response;
    } catch (error) {
      if (error instanceof Error) {
        if (error.name === "TimeoutError" || error.name === "AbortError")
          failure = { source, reason: "timeout" };
        else if (error.message === "provider_response_too_large")
          failure = { source, reason: "oversized" };
        else if (error instanceof TypeError && error.message === "fetch failed")
          failure = { source, reason: "network" };
      }
      throw error;
    }
  };
  const tasks: Array<() => Promise<Report[]>> = searches.map(({ keywords, hours }) => async () => {
    const articles = await searchGoogleNews(
      keywords,
      { when: hours + "h", maxAttempts: 1, requestTimeoutMs: 6000 },
      request,
    );
    return articles.flatMap((a) => {
      const age = now - Date.parse(a.dateTime);
      if (!Number.isFinite(age) || age < 0 || age >= hours * 3600_000 || !isCompanyNews(a.title))
        return [];
      const row = makeReport(a.title, a.url, a.source.title, a.dateTime, now);
      if (!row) return [];
      // Only backfill concrete developments for the less frequently searched pool.
      if (
        age >= 2 * 3600_000 &&
        (!developing(row) || !row.candidates.some((id) => regularIds.has(id)))
      )
        return [];
      return [row];
    });
  });
  async function readXml(url: string) {
    const response = await request(url, {
      ...(url === EDGAR_URL ? { signal: AbortSignal.timeout(12_000) } : {}),
      headers: {
        Accept: "application/rss+xml, application/atom+xml, application/xml",
        "User-Agent": "Newsbeat/1.0 (hello@rarebird.network)",
      },
    });
    if (!response.ok) throw new Error("news_source_unavailable");
    return response.text();
  }
  if (edgar)
    tasks.push(async () =>
      parseFilings(await readXml(EDGAR_URL)).flatMap((a) => {
        const row = makeReport(a.title, a.url, a.publisher, a.published_at, now);
        return row ? [row] : [];
      }),
    );
  if (publisher)
    tasks.push(async () => {
      const xml = await readXml(publisher.url);
      assertFeedXml(xml);
      return parseFeed(xml, publisher.publisher).flatMap((a) => {
        const row = makeReport(a.title, a.url, a.publisher, a.published_at ?? "", now);
        return row ? [row] : [];
      });
    });
  // Two waves cap concurrency without running one request per company.
  const results: PromiseSettledResult<Report[]>[] = [];
  for (let i = 0; i < tasks.length; i += 3)
    results.push(...(await Promise.allSettled(tasks.slice(i, i + 3).map((task) => task()))));
  const reports = deduplicate(
    [],
    results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])),
  );
  const notes: string[] = [];
  const sources_ok = results.filter((r) => r.status === "fulfilled").length;
  if (sources_ok < tasks.length)
    notes.push(
      tasks.length === 1
        ? "The scheduled news source was unavailable."
        : `${tasks.length - sources_ok} news sources were unavailable in this collection.`,
    );
  const result: Collection = {
    reports,
    quotes: [],
    source_checks: tasks.length,
    sources_ok,
    notes,
  };
  const only = results.length === 1 ? results[0] : undefined;
  if (only?.status === "rejected") {
    if (only.reason instanceof Error && only.reason.message === "invalid_feed")
      result.source_failure = { source, reason: "invalid_feed" };
    else if (failure) result.source_failure = failure;
  }
  return result;
}
export async function collectProviders(
  previous: Memory,
  now: number,
  fetcher: typeof fetch = fetch,
): Promise<Collection> {
  const news = await collectNews(previous.coverage.news_round ?? 0, now, fetcher);
  const { reports, notes } = news;
  const request = boundedFetch(fetcher, AbortSignal.timeout(8000));
  const key = process.env.ALPACA_API_KEY?.trim() || process.env.APCA_API_KEY_ID?.trim();
  const secret = process.env.ALPACA_SECRET_KEY?.trim() || process.env.APCA_API_SECRET_KEY?.trim();
  let quotes: Quote[] = [];
  if (!key || !secret)
    notes.push(
      "Stock quotes are not configured. News remains available without market measurements.",
    );
  else {
    const identities = new Set(
      [...reports, ...previous.reports].flatMap((r) => r.candidates).slice(0, 240),
    );
    const stocks = STOCKS.filter((stock) => identities.has(stock.beat_id)).slice(0, 80);
    if (stocks.length) {
      const feed = process.env.NEWSBEAT_STOCK_FEED === "sip" ? "sip" : "iex";
      try {
        const response = await request(
          "https://data.alpaca.markets/v2/stocks/snapshots?" +
            new URLSearchParams({ symbols: stocks.map((s) => s.ticker).join(","), feed }),
          {
            headers: {
              "APCA-API-KEY-ID": key,
              "APCA-API-SECRET-KEY": secret,
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(6000),
          },
        );
        if (!response.ok) throw new Error("stock_provider_unavailable");
        quotes = parseStockSnapshot(await response.json(), stocks, now, feed);
        if (quotes.length < stocks.length)
          notes.push(
            `Quotes were returned for ${quotes.length} of ${stocks.length} requested companies.`,
          );
      } catch {
        notes.push("The stock quote provider was unavailable in this collection.");
      }
    }
  }
  return { ...news, quotes };
}
