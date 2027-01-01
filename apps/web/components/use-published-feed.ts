"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FeedSchema,
  FRESH_MS,
  NEWS_FRESH_MS,
  NEWS_INTERVAL_MS,
  MINUTE_QUOTE_FRESH_MS,
  DEVELOPING_NEWS_MS,
  quoteFreshMs,
  type Feed,
} from "@rarebird/contracts";
import { currentQuote } from "./stock-observation";

const RETRY_MS = 10 * 60_000;

function nextCheck(feed: Feed, now: number, background: boolean) {
  if (!feed.coverage.collection_enabled) return 0;
  const generated = feed.generated_at ? Date.parse(feed.generated_at) : 0;
  // generated_at marks the start of collection. Leave ten seconds to publish
  // before the :32 or :02 cache rollover, then read four seconds later.
  const offset = generated % NEWS_INTERVAL_MS < 22_000 ? 36_000 : NEWS_INTERVAL_MS + 6_000;
  const slot = (Math.floor((now - offset) / NEWS_INTERVAL_MS) + 1) * NEWS_INTERVAL_MS;
  // Skip only the edition already loaded. Later reads also check for price updates.
  return slot + offset + (!background && generated >= slot ? NEWS_INTERVAL_MS : 0);
}

function checked(feed: Feed) {
  return feed.coverage.price_check ? Date.parse(feed.coverage.price_check.checked_at) : 0;
}

// Price enrichment republishes the same news timestamp. An older CDN response must
// never roll a wire back, even when both editions have the same news timestamp.
function latest(previous: Feed | null, incoming: Feed) {
  if (!previous?.generated_at) return incoming;
  const current = Date.parse(previous.generated_at);
  const next = incoming.generated_at ? Date.parse(incoming.generated_at) : 0;
  if (next < current || (next === current && checked(previous) > checked(incoming)))
    return previous;
  return incoming;
}

export function usePublishedFeed(
  stock: string | null = null,
  initialized = true,
  keepEdition = false,
) {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<"limited" | "unavailable" | null>(null);
  const [lastAutomatic, setLastAutomatic] = useState(false);
  const active = useRef<(() => void) | null>(null);
  const [now, setNow] = useState(0);
  const [paused, setPaused] = useState(false);
  const [offline, setOffline] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [due, setDue] = useState(0);
  const failures = useRef(0);
  const last = useRef<{ url: string; data: Feed; revision: string | null } | null>(null);
  const wire = keepEdition && !stock;
  const read = useCallback(
    (background: boolean) => {
      // Manual refresh and a scheduled check can land on the same tick.
      if (active.current) return;
      const controller = new AbortController();
      let alive = true;
      if (background) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setRefreshing(false);
        setProblem(null);
        setDue(0);
        // A manual wire refresh keeps the rows visible. Research clears on symbol changes.
        if (!wire) setFeed(null);
      }
      const timeout = window.setTimeout(() => controller.abort(), 12000);
      function cancel() {
        if (!alive) return;
        alive = false;
        active.current = null;
        window.clearTimeout(timeout);
        controller.abort();
      }
      active.current = cancel;
      async function load() {
        let limited = false;
        let retryAt = 0;
        const url = "/api/feed" + (stock ? "?symbol=" + encodeURIComponent(stock) : "");
        const previous = last.current?.url === url ? last.current : null;
        const since = background ? previous?.revision : null;
        try {
          const query = since ? (stock ? "&since=" : "?since=") + since : "";
          const response = await fetch(url + query, { signal: controller.signal });
          if (response.status === 429) {
            limited = true;
            const retry = response.headers.get("Retry-After");
            if (retry)
              retryAt = /^\d+$/.test(retry)
                ? Date.now() + Number(retry) * 1000
                : Date.parse(retry) || 0;
          }
          if (!response.ok) throw new Error("feed_unavailable");
          const revision = response.headers.get("X-NewsBeat-Revision");
          const value = await response.json();
          // A compact response can only extend the exact edition requested.
          if (value?.unchanged === true && (!since || (revision && revision !== since)))
            throw new Error("feed_revision_mismatch");
          const data = FeedSchema.parse(
            value?.unchanged === true && previous
              ? {
                  ...previous.data,
                  generated_at: value.generated_at,
                  expires_at: value.expires_at,
                  coverage: { ...previous.data.coverage, news_round: value.news_round },
                }
              : value,
          );
          if (!alive) return;
          const at = Date.now();
          failures.current = 0;
          const accepted = latest(previous?.data ?? null, data);
          if (accepted === data) {
            last.current = {
              url,
              data,
              revision: revision && /^[a-f0-9]{24}$/.test(revision) ? revision : null,
            };
          }
          setFeed(accepted);
          setLastAutomatic(background);
          setNow(at);
          setProblem(null);
          setDue(nextCheck(accepted, at, background));
        } catch {
          if (!alive) return;
          if (!background) {
            last.current = null;
            setFeed(null);
          }
          setProblem(limited ? "limited" : "unavailable");
          if (previous?.data.coverage.collection_enabled ?? wire) {
            const delay = Math.min(3, ++failures.current) * RETRY_MS;
            setDue(Math.max(Date.now() + delay, retryAt));
          }
        } finally {
          window.clearTimeout(timeout);
          if (alive) {
            alive = false;
            active.current = null;
            setRefreshing(false);
            setLoading(false);
          }
        }
      }
      void load();
      return cancel;
    },
    [wire, stock],
  );
  useEffect(() => {
    if (!initialized) return;
    last.current = null;
    failures.current = 0;
    read(false);
    return () => active.current?.();
  }, [initialized, read]);

  // Keep the deadline while asleep, then catch up once regardless of how many
  // editions were missed. Neither typing nor local expiry starts a request.
  useEffect(() => {
    if (!initialized) return;
    let timer: number | undefined;
    let cancel: (() => void) | undefined;
    function schedule() {
      window.clearTimeout(timer);
      setOffline(!navigator.onLine);
      if (paused || document.hidden || !navigator.onLine) {
        cancel?.();
        cancel = undefined;
        setRefreshing(false);
        return;
      }
      if (!due || loading || cancel) return;
      const wait = due - Date.now();
      if (wait <= 0) cancel = read(true);
      else timer = window.setTimeout(schedule, Math.min(wait, 2_147_483_647));
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("online", schedule);
    window.addEventListener("offline", schedule);
    return () => {
      window.clearTimeout(timer);
      cancel?.();
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("online", schedule);
      window.removeEventListener("offline", schedule);
    };
  }, [initialized, paused, loading, due, read]);
  // Expire evidence locally. Page views and expiry never start inference or provider requests.
  useEffect(() => {
    if (!feed) return;
    const deadlines = [
      feed.expires_at,
      ...(feed.coverage.price_check
        ? [MINUTE_QUOTE_FRESH_MS, 12 * 3600_000].map((age) =>
            new Date(Date.parse(feed.coverage.price_check!.checked_at) + age).toISOString(),
          )
        : []),
      feed.generated_at
        ? new Date(
            Date.parse(feed.generated_at) +
              (feed.coverage.collection_enabled ? NEWS_FRESH_MS : FRESH_MS),
          ).toISOString()
        : null,
      ...feed.reports.flatMap((r) => [
        ...(r.developing_news
          ? [new Date(Date.parse(r.published_at) + DEVELOPING_NEWS_MS).toISOString()]
          : []),
        ...[r, ...(r.also_reported_by ?? [])].map((item) =>
          new Date(Date.parse(item.published_at) + 12 * 3600_000).toISOString(),
        ),
      ]),
      ...feed.signals.map((s) => s.expires_at),
      ...feed.signals.map((s) => new Date(Date.parse(s.published_at) + 3600_000).toISOString()),
      ...[...(feed.quotes ?? []), ...feed.signals.map((s) => s.market.quote)].flatMap((q) =>
        q
          ? [quoteFreshMs(q), 12 * 3600_000].map((age) =>
              new Date(Date.parse(q.observed_at) + age).toISOString(),
            )
          : [],
      ),
    ]
      .flatMap((value) => (value ? [Date.parse(value)] : []))
      .filter((at) => at > now);
    const timer = deadlines.length
      ? setTimeout(() => setNow(Date.now()), Math.max(1, Math.min(...deadlines) - Date.now() + 1))
      : undefined;
    const visible = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [feed, now]);

  // A lead ages into the ordinary wire locally, without another feed read.
  const edition = useMemo(() => {
    if (!feed) return null;
    let changed = false;
    const reports = feed.reports.map((r) => {
      const expired = r.developing_news && now - Date.parse(r.published_at) >= DEVELOPING_NEWS_MS;
      const others = r.also_reported_by?.filter(
        (item) => now - Date.parse(item.published_at) < 12 * 3600_000,
      );
      if (!expired && others?.length === r.also_reported_by?.length) return r;
      changed = true;
      return {
        ...r,
        developing_news: expired ? false : r.developing_news,
        also_reported_by: others,
      };
    });
    if (!changed) return feed;
    reports.sort(
      (a, b) =>
        Number(!!b.developing_news) - Number(!!a.developing_news) ||
        b.published_at.localeCompare(a.published_at),
    );
    return { ...feed, reports };
  }, [feed, now]);
  const available = useMemo(
    () =>
      feed?.signals
        .filter((s) => Date.parse(s.expires_at) > now)
        .map((s) => {
          const quote = s.market.quote;
          if (!quote && s.kind === "news_watch") return s;
          const valid =
            quote &&
            quote.beat_id === s.beat_id &&
            quote.symbol === s.ticker &&
            Date.parse(quote.observed_at) <= now &&
            now - Date.parse(quote.observed_at) < 12 * 3600_000
              ? quote
              : null;
          const current = valid && currentQuote(valid, now) && s.market.status === "current";
          const expired = s.kind === "developing" && now - Date.parse(s.published_at) >= 3600_000;
          const paired =
            s.market.reaction_percent !== null &&
            s.market.reaction_start &&
            s.market.reaction_end &&
            Date.parse(s.market.reaction_start) <= Date.parse(s.published_at) &&
            Date.parse(s.market.reaction_end) >= Date.parse(s.published_at) &&
            s.market.reaction_end === quote?.observed_at;
          if (current && !expired && (s.kind === "news_watch" || paired)) return s;
          return {
            ...s,
            kind: "news_watch" as const,
            context: expired
              ? "The early observation window has ended."
              : "A current price comparison is unavailable.",
            market: {
              ...s.market,
              quote: valid,
              status: current
                ? ("current" as const)
                : valid
                  ? ("last_observation" as const)
                  : ("unavailable" as const),
              reaction_percent: null,
              reaction_start: null,
              reaction_end: null,
            },
          };
        }) ?? [],
    [feed, now],
  );
  return {
    available,
    feed: edition,
    published: feed,
    loading,
    failed: problem !== null,
    limited: problem === "limited",
    now,
    paused,
    togglePause: () => setPaused((value) => !value),
    offline,
    refreshing,
    lastAutomatic,
    refresh: () => {
      read(false);
    },
  };
}
