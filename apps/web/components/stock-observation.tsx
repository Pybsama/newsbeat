import { quoteFreshMs, type Quote, type Report, type Signal } from "@rarebird/contracts";
import { companies } from "@/lib/report-companies";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
export const price = (quote: Quote) => usd.format(quote.price);
export const reaction = (value: number) => (value > 0 ? "+" : "") + value.toFixed(2) + "%";
export const currentQuote = (q: Quote, now: number) => {
  const age = now - Date.parse(q.observed_at);
  return age >= 0 && age < quoteFreshMs(q) && q.kind !== "daily_close";
};

export function quoteIndex(quotes: Quote[], signals: Signal[], now: number) {
  const index = new Map<string, Quote>();
  function add(q: Quote) {
    const at = Date.parse(q.observed_at);
    if (at > now || now - at >= 12 * 3600_000 || companies.get(q.beat_id)?.ticker !== q.symbol)
      return;
    const prev = index.get(q.beat_id);
    if (!prev || at > Date.parse(prev.observed_at)) index.set(q.beat_id, q);
  }
  for (const q of quotes) add(q);
  for (const s of signals) {
    const q = s.market.quote;
    if (q && q.beat_id === s.beat_id && q.symbol === s.ticker) add(q);
  }
  return index;
}

// A company finding can have supporting articles and syndicated copies.
// Only the primary article has the time window measured by this finding.
export function primarySignals(
  signals: Signal[],
  reports: Report[],
  source: string,
  ticker: string,
) {
  const stories = new Map(reports.map((r) => [r.id, r]));
  const index = new Map<string, Signal>();
  // Keep the full set of verified issuers so the ticker picker remains usable
  // after choosing a watch, including when a story names several companies.
  const watchIds = new Map<string, Set<string>>();
  for (const signal of signals) {
    const primary = signal.evidence[0];
    const report = primary && stories.get(primary.id);
    if (
      !primary ||
      !report ||
      report.url !== primary.url ||
      report.published_at !== signal.published_at ||
      !report.candidates.includes(signal.beat_id) ||
      companies.get(signal.beat_id)?.ticker !== signal.ticker ||
      (source && source !== report.source)
    )
      continue;
    if (signal.kind === "developing") {
      const ids = watchIds.get(report.id) ?? new Set<string>();
      ids.add(signal.beat_id);
      watchIds.set(report.id, ids);
    }
    if (ticker && ticker !== signal.ticker) continue;
    const previous = index.get(report.id);
    if (!previous || (previous.kind !== "developing" && signal.kind === "developing")) {
      index.set(report.id, signal);
    }
  }
  return { findings: index, watchIds };
}

export function StockObservation({ quote, now }: { quote: Quote; now: number }) {
  const current = currentQuote(quote, now);
  return (
    <div className="story-quote" data-current={current}>
      <b>
        {quote.symbol} {price(quote)}
      </b>
      <span>
        {current ? "Observed" : "Last observed"}{" "}
        <time dateTime={quote.observed_at}>{quote.observed_at.slice(11, 19)} UTC</time>
      </span>
      <span>
        Alpaca · {quote.feed.toUpperCase()} {quote.kind.replaceAll("_", " ")}
      </span>
    </div>
  );
}
