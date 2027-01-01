import { MINUTE_QUOTE_FRESH_MS, type Feed } from "@rarebird/contracts";

const time = (value: string) =>
  new Date(value).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }) + " UTC";

type PriceCheck = NonNullable<Feed["coverage"]["price_check"]>;
export function LastScreen({ check, now }: { check: PriceCheck; now: number }) {
  const { screen } = check;
  const age = now - Date.parse(check.checked_at);
  if (!screen || age < 0 || age >= 12 * 3600_000) return null;
  const reasons = [
    ["Outside this batch", screen.eligible - screen.selected],
    ["No fresh quote", screen.missing_quote],
    ["No pre-report price", screen.missing_baseline],
    ["Waiting for a full minute", screen.waiting],
    ["Gaps in price data", screen.gaps],
    ["Moved at least 0.35%", screen.moved],
    ["No AI review", screen.unreviewed],
    ["Failed evidence checks", screen.rejected],
    ["Low novelty", screen.low_novelty],
  ] as const;
  const notice = {
    checked: "",
    no_data: "No recent stock prices were available.",
    unavailable: "The stock feed was unavailable.",
    scoring_off: "AI scoring was off.",
    scoring_failed: "The AI review could not finish.",
    budget_limit: "The AI review limit was reached.",
  }[check.status];
  return (
    <details className="last-screen">
      <summary>
        <span>{age >= MINUTE_QUOTE_FRESH_MS ? "Past screen" : "Last screen"}</span>
        <time dateTime={check.checked_at}>{time(check.checked_at)}</time>
        <span>
          <b>
            {check.received}/{check.requested}
          </b>{" "}
          <span className="screen-unit">tickers </span>priced
        </span>
        <span>
          <b>{screen.qualified}</b> early {screen.qualified === 1 ? "match" : "matches"}
        </span>
      </summary>
      <p>
        {screen.eligible ? (
          <>
            Of {screen.eligible} story and ticker {screen.eligible === 1 ? "pair" : "pairs"},{" "}
            {check.comparable} had comparable prices. In {check.quiet} of those, the stock moved
            less than 0.35% from its pre-report price.
          </>
        ) : (
          "No developing stories met the screening criteria."
        )}{" "}
        {check.scored} new TypeSafe AI {check.scored === 1 ? "review" : "reviews"} in this batch.{" "}
        {notice}
      </p>
      <ul>
        {reasons.map(
          ([label, count]) =>
            count > 0 && (
              <li key={label}>
                {label} <b>{count}</b>
              </li>
            ),
        )}
      </ul>
    </details>
  );
}
