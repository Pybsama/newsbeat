"use client";

import { useState } from "react";
import { matchStocks } from "@rarebird/api/matcher";

type Example = { headline: string; expected: string[] };

export function HeadlineLab({ examples }: { examples: Example[] }) {
  const [text, setText] = useState(examples[0].headline);
  const [matches, setMatches] = useState(() => matchStocks(text));
  const [submitted, setSubmitted] = useState(true);

  function run(headline: string) {
    setText(headline);
    setMatches(matchStocks(headline.trim()));
    setSubmitted(true);
  }

  return (
    <section aria-labelledby="match-title">
      <h2 id="match-title">01 / Match a headline</h2>
      <p>
        Type a fictional headline or select an example. The feed’s company matcher runs in your
        browser.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          run(text);
        }}
      >
        <label className="lab-caption" htmlFor="headline">
          Headline <span>12–500 characters</span>
        </label>
        <textarea
          id="headline"
          spellCheck={false}
          value={text}
          minLength={12}
          maxLength={500}
          required
          rows={2}
          onChange={(event) => {
            setText(event.target.value);
            setSubmitted(false);
          }}
        />
        <div className="lab-answer">
          <button type="submit" disabled={text.trim().length < 12}>
            Match headline
          </button>
          <div role="status" aria-label="Company matches">
            {!submitted
              ? text.trim().length < 12
                ? "Type at least 12 characters"
                : "Ready to test"
              : matches.length === 0
                ? "No company match"
                : matches.map(({ ticker, label }) => (
                    <div key={ticker}>
                      <strong>{ticker}</strong> · {label}
                    </div>
                  ))}
          </div>
        </div>
      </form>
      <div className="lab-caption">
        Try an example <span>Expected</span>
      </div>
      <div className="lab-list">
        {examples.map(({ headline, expected }) => (
          <button
            type="button"
            key={headline}
            aria-pressed={submitted && headline === text}
            onClick={() => run(headline)}
          >
            <span>{headline}</span>
            <span>{expected.join(", ") || "None"}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

type Scenario = {
  id: string;
  label: string;
  headline: string;
  kind: string;
  reaction: number | null;
  explanation: string;
};

const labels: Record<string, string> = {
  developing: "Early watch",
  market_move: "Market move",
  news_watch: "News watch",
};

export function SignalLab({ examples }: { examples: Scenario[] }) {
  const [selected, select] = useState(examples[0]);
  return (
    <section aria-labelledby="signal-title">
      <h2 id="signal-title">02 / Compare signals</h2>
      <p>
        One NVIDIA story, five scenarios. Pick a row to see how price history and news freshness
        affect the signal.
      </p>
      <div className="lab-caption">
        Sample story <span>NVDA · 14:20 UTC</span>
      </div>
      <div className="lab-story">{selected.headline}</div>
      <div className="lab-caption lab-scenarios">
        <span>Scenario</span>
        <span>Change</span>
        <span>Signal</span>
      </div>
      <div className="lab-list">
        {examples.map((scenario) => {
          const { reaction, kind, id, label } = scenario;
          return (
            <button
              type="button"
              className="lab-scenarios"
              key={id}
              aria-pressed={id === selected.id}
              onClick={() => select(scenario)}
            >
              <span>{label}</span>
              <span className={reaction === null ? "" : reaction < 0 ? "lab-down" : "lab-up"}>
                {reaction === null
                  ? "Unknown"
                  : (reaction > 0 ? "+" : "") + reaction.toFixed(2) + "%"}
              </span>
              <span>{labels[kind]}</span>
            </button>
          );
        })}
      </div>
      <div className="lab-reason" role="status" aria-label="Signal explanation">
        <strong>{labels[selected.kind]}</strong>
        <p>{selected.explanation}</p>
        <p className="lab-replay">
          Replay after <a href="https://github.com/thepeternemec/newsbeat#quickstart">setup</a>
        </p>
        <code>npm run demo -- --scenario {selected.id}</code>
      </div>
      <p>
        <a href="https://github.com/thepeternemec/newsbeat/blob/main/examples/news-to-signal.mjs">
          View the example code ↗
        </a>
      </p>
    </section>
  );
}
