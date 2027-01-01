import FeedConsole from "@/components/feed-console";
import type { Metadata } from "next";
import { Icon } from "@/components/icons";
import SignalExample from "@/components/signal-example";
import { createDemo } from "../../../../examples/news-to-signal.mjs";
import "./developers.css";

export const metadata: Metadata = {
  title: "Feed API",
  description:
    "Read recent U.S. company news as JSON, filter by ticker, and inspect a sample Newsbeat signal.",
  alternates: { canonical: "/developers" },
};

const endpoints = [
  ["/api/feed", "Latest edition"],
  ["/api/feed?symbol=F", "Reports and signals for Ford"],
  ["/api/search?q=Ford", "Company name or ticker lookup"],
  ["/api/health", "Collection and scoring settings"],
];

const clock = (at: string) => at.slice(11, 16) + " UTC";

export default function Developers() {
  const example = createDemo();
  const [signal] = example.feed.signals;
  return (
    <main id="main" className="shell developer-docs">
      <header className="api-intro">
        <h1>Newsbeat API</h1>
        <p>Read only · JSON · No API key</p>
        <a href="/playground">Try the playground →</a>
      </header>
      <section className="api-section" id="feed" aria-labelledby="request-title">
        <h2 id="request-title">
          <span aria-hidden>01 /</span> Request console
        </h2>
        <p>Read the latest edition of U.S. company news.</p>
        <FeedConsole />
      </section>
      <section className="api-section" aria-labelledby="endpoints-title">
        <h2 id="endpoints-title">
          <span aria-hidden>02 /</span> Endpoints
        </h2>
        <ul className="api-endpoints">
          {endpoints.map(([url, description]) => (
            <li key={url}>
              <a href={url} target="_blank" rel="noreferrer">
                <span className="endpoint-url">
                  <span>GET</span>
                  <code>{url}</code>
                  <Icon name="external" size={14} />
                </span>
                <span className="endpoint-description">{description}</span>
              </a>
            </li>
          ))}
        </ul>
        <p>
          When automatic collection is on, Newsbeat checks a rotating set of news sources every
          minute. On weekdays from 9:30 a.m. to 4 p.m. New York time, Newsbeat makes at most one
          shared price request per minute, only for stocks with qualifying developments from the
          past hour. AI reviews have a separate daily limit.
        </p>
        <p>
          Check <code>generated_at</code> for the edition time and <code>observed_at</code> on each
          quote for the price timestamp. Stories expire 12 hours after publication.
        </p>
        <p>
          To save bandwidth, send the last <code>X-NewsBeat-Revision</code> header value as the{" "}
          <code>since</code> query parameter on the same feed URL. When <code>unchanged</code> is
          true, keep your previous feed, replace <code>generated_at</code> and{" "}
          <code>expires_at</code>, and copy <code>news_round</code> into{" "}
          <code>coverage.news_round</code>.
        </p>
      </section>
      <section className="api-section" id="approach" aria-labelledby="approach-title">
        <h2 id="approach-title">
          <span aria-hidden>03 /</span> Market signals
        </h2>
        <p>
          <code>reports</code> lists headlines, sources and timestamps. When scoring is on,{" "}
          <code>signals</code> groups qualifying stories by ticker with available stock
          observations.{" "}
          <a href="/about">
            Methodology <Icon name="arrow" size={14} />
          </a>
        </p>
        <SignalExample json={JSON.stringify(example, null, 2)}>
          {signal ? (
            <ol>
              <li>
                <span>01</span>
                <div>
                  <h3>Match the headline</h3>
                  <p>“{signal.headline}”</p>
                  <samp>
                    {clock(signal.published_at)} → {signal.ticker}
                  </samp>
                </div>
              </li>
              <li>
                <span>02</span>
                <div>
                  <h3>Check the evidence</h3>
                  <p>TypeSafe AI rates the story’s relevance to the company and how much is new.</p>
                  <samp>
                    Relevance {signal.judgment.relevance} · Novelty {signal.judgment.novelty}
                  </samp>
                </div>
              </li>
              <li>
                <span>03</span>
                <div>
                  <h3>Measure the reaction</h3>
                  <p>
                    {signal.market.reaction_percent == null ? (
                      "The price reaction can’t be measured from these observations."
                    ) : (
                      <>
                        The stock moved {signal.market.reaction_percent.toFixed(2)}% between
                        observations.
                      </>
                    )}
                  </p>
                  <samp>
                    {clock(example.feed.generated_at!)} →{" "}
                    {
                      {
                        developing: "Early watch",
                        market_move: "Measured move",
                        news_watch: "News watch",
                      }[signal.kind]
                    }
                  </samp>
                </div>
              </li>
            </ol>
          ) : (
            <p>No company matched the evidence checks in this example.</p>
          )}
        </SignalExample>
      </section>
    </main>
  );
}
