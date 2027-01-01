"use client";
import { useMemo, useState } from "react";
import type { Report } from "@rarebird/contracts";
import styles from "./terminal-activity.module.css";

const HOUR = 3600000;
// Include a report exactly at the edition boundary in the final interval.
export function publicationBins(times: number[], at: number, hours: number) {
  const count = hours === 3 ? 18 : 24;
  const start = at - hours * HOUR;
  const step = (at - start) / count;
  const bins = Array<number>(count).fill(0);
  for (const t of times) {
    if (t >= start && t <= at) bins[Math.min(count - 1, Math.floor((t - start) / step))]!++;
  }
  return bins;
}

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

function chartData(reports: Report[], at: number, range?: number) {
  const published = reports.map((r) => Date.parse(r.published_at)).filter((t) => t <= at);
  const recent = published.filter((t) => t >= at - 3 * HOUR);
  const hours = range ?? (recent.length >= published.length * 0.9 ? 3 : 12);
  const start = at - hours * HOUR;
  const width = at - start;
  const times = (hours === 3 ? recent : published.filter((t) => t >= start)).sort((a, b) => a - b);
  const bins = publicationBins(times, at, hours);
  const count = bins.length;
  const step = width / count;
  const peak = Math.max(1, ...bins);
  const total = times.length;
  const max = Math.max(2, total);
  const ticks =
    max < 8
      ? [0, Math.round(max / 2), max]
      : [0, Math.round(max / 4), Math.round(max / 2), Math.round(max * 0.75), max];
  const y = (n: number) => 100 - (96 * n) / max;

  // Horizontal steps are real intervals between publications, never interpolated prices.
  const path =
    "M0 100" +
    times.map((t, i) => " H" + ((t - start) / width) * 600 + " V" + y(i + 1)).join("") +
    " H600";
  return { hours, start, width, bins, count, step, peak, total, max, ticks, y, path };
}

export default function Activity({
  reports,
  at,
  pane = "04",
}: {
  reports: Report[];
  at: number;
  pane?: string;
}) {
  // Follow filtered editions until the user explicitly picks a range.
  const [range, setRange] = useState<number>();
  const { hours, start, width, bins, count, step, peak, total, max, ticks, y, path } = useMemo(
    () => chartData(reports, at, range),
    [reports, at, range],
  );
  const [cursor, setCursor] = useState<number | null>(null);
  const active = cursor !== null ? Math.min(count - 1, cursor) : null;

  function intervalAt(plot: HTMLDivElement, x: number) {
    const box = plot.getBoundingClientRect();
    const ratio = (x - box.left) / Math.max(1, box.width);
    return Math.max(0, Math.min(count - 1, Math.floor(ratio * count)));
  }

  return (
    <section className="term-panel news-activity" aria-label="News volume">
      <div className="term-bar">
        <span className="pane-id" aria-hidden>
          {pane}
        </span>
        <h2 id="activity-title" tabIndex={-1}>
          News activity
        </h2>
        <div className="ranges" role="group" aria-label="Activity window">
          {[3, 12].map((h) => (
            <button
              type="button"
              key={h}
              aria-pressed={hours === h}
              onClick={() => {
                setRange(h);
                setCursor(null);
              }}
            >
              {h}h
            </button>
          ))}
        </div>
      </div>
      <div className="chart-body">
        <div className="plot-readout">
          <b>
            {total} {total === 1 ? "story" : "stories"} in {hours} hours
          </b>
          <span>
            {active === null
              ? "UTC"
              : clock(start + active * step) +
                "–" +
                clock(start + (active + 1) * step) +
                " · " +
                bins[active]}
          </span>
        </div>
        <div
          key={`${at}:${hours}`}
          className={`chart-plot ${styles.plot}`}
          role="img"
          aria-label={
            "Cumulative reports and volume per " +
            step / 60000 +
            " minutes. " +
            bins.join(", ") +
            " reports by interval, UTC."
          }
          onPointerDown={(e) => {
            if (e.pointerType === "touch" && e.isPrimary) {
              const next = intervalAt(e.currentTarget, e.clientX);
              setCursor(active === next ? null : next);
            }
          }}
          onPointerMove={(e) => {
            if (e.isPrimary) setCursor(intervalAt(e.currentTarget, e.clientX));
          }}
          onPointerCancel={() => setCursor(null)}
          onPointerLeave={(e) => {
            // Let readers lift their finger to see a selected interval.
            if (e.pointerType !== "touch") setCursor(null);
          }}
        >
          <div className="chart-line">
            {ticks.map((n) => (
              <span
                key={n}
                className="axis-value"
                data-peak={n === total && total === max}
                style={{ top: y(n) + "%" }}
              >
                {n}
              </span>
            ))}
            <svg aria-hidden="true" viewBox="0 0 600 100" preserveAspectRatio="none">
              <defs>
                <linearGradient id="activity-fill" x1="0" x2="0" y1="0" y2="1">
                  <stop stopColor="var(--accent)" stopOpacity="0.22" />
                  <stop offset="1" stopColor="var(--accent)" stopOpacity="0.015" />
                </linearGradient>
              </defs>
              {ticks.map((n) => (
                <path
                  key={n}
                  d={"M0 " + y(n) + "H600"}
                  stroke="var(--line)"
                  strokeDasharray="3 4"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {total > 0 && (
                <path className={styles.trace} d={path + " V100 H0 Z"} fill="url(#activity-fill)" />
              )}
              <path
                className={total > 0 ? styles.trace : undefined}
                d={path}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="1.8"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {total > 0 && (
              <i className={`last-point ${styles.point}`} style={{ top: y(total) + "%" }} />
            )}
          </div>
          <div className="histogram">
            {bins.map((n, i) => (
              <div
                key={i}
                className={n > 0 ? styles.bar : undefined}
                style={{
                  height: (100 * n) / peak + "%",
                  animationDelay: n > 0 ? `calc(var(--sweep) * ${i / count})` : undefined,
                }}
                data-active={active === i}
              />
            ))}
          </div>
          {active !== null && (
            <i className="crosshair" style={{ left: ((active + 0.5) * 100) / count + "%" }} />
          )}
        </div>
        <div className="time-axis">
          {[0, 1, 2, 3].map((i) => (
            <span key={i}>{clock(start + (i * width) / 3)}</span>
          ))}
        </div>
        <div className="plot-key">
          <span>Cumulative</span>
          <span>Reports / {step / 60000} min</span>
        </div>
      </div>
    </section>
  );
}
