import type { Report } from "@rarebird/contracts";

const date = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });

function pickup(report: Report) {
  return Date.parse(report.first_seen_at) - Date.parse(report.published_at);
}

function elapsed(ms: number) {
  if (ms < 1000) return "<1s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m " + (seconds % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

// Grouped reports count once. Exclude inconsistent publisher clocks from the median.
export function PickupSummary({ reports, at }: { reports: Report[]; at: number }) {
  const values = reports
    .filter((r) => Date.parse(r.published_at) > at - 3600_000 && Date.parse(r.first_seen_at) <= at)
    .map(pickup)
    .filter((ms) => ms >= 0)
    .sort((a, b) => a - b);
  const n = values.length;
  if (!n) return null;
  const fast = values.filter((ms) => ms < 120_000).length;
  const median = (values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2;
  return (
    <span
      className="pickup-summary"
      title="Publication to first seen for displayed stories published in the hour ending at the edition time"
    >
      <span>
        <span className="median-label">Median </span>pickup <b>{elapsed(median)}</b>
      </span>
      <span>
        {fast}/{n} under 2m <span className="pickup-window">· 1h</span>
      </span>
    </span>
  );
}

function Stamp({ label, at }: { label: string; at: string }) {
  return (
    <span>
      {label}{" "}
      <time dateTime={at} title={at}>
        {date.format(Date.parse(at))} {at.slice(11, 19)} UTC
      </time>
    </span>
  );
}

export function ReportTiming({ report, reviewed }: { report: Report; reviewed?: string }) {
  const lag = pickup(report);
  return (
    <small className="report-timing">
      <Stamp label="Published" at={report.published_at} />
      <Stamp label="First seen" at={report.first_seen_at} />
      <span>
        Pickup <b>{lag >= 0 ? elapsed(lag) : "Unknown"}</b>
      </span>
      {reviewed && <Stamp label="TypeSafe AI" at={reviewed} />}
    </small>
  );
}
