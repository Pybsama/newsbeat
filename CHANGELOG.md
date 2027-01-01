# Changelog

## 2027-01-01 · Early watches and news pickup

The terminal separates developing headlines from early watches and shows the time from publication to discovery. Open the last stock screen to see which stories had usable prices and which passed review. Scheduled price and AI checks now skip NYSE holidays and stop at scheduled early closes for 2027–2029.

NewsBeat now checks priority events every two minutes and includes up to three companies with developing stories or coverage from multiple publishers in the same search. The 32 frequent issuers rotate every 16 minutes. The SEC feed gets eight checks per half hour, down from nine. The terminal shows how many recent stories arrived in under two minutes.

Replay any of the [five playground scenarios](examples/README.md#walk-through-a-news-signal-offline) locally. The command-line demo now handles missing prices and displays the largest observed move.

## 2026-12-31 · News terminal and contributor quickstart

The terminal groups repeated coverage, surfaces developing stories and links reports to stock observations. The Vercel job checks one rotating news source each minute when enabled. Optional price checks share that job and target stocks with developing stories.

The demo, web app and standalone API now build the engine automatically. Git hooks are opt-in. The scheduled collector replaces the old deployment-time import.

The [browser playground](https://news-beat.vercel.app/playground) shares headline examples with the test suite. Visitors can test a company match locally, explore five fictional signal scenarios and contribute a case from GitHub.

## Developer workflow and original project idea

Restored the original October emphasis on source-linked answers and November's evidence and freshness principles in the README. Added a public engine entry point, a fully offline news-to-signal example, a validated feed client and an embedding guide. Local web and collector commands now share the root configuration. Formatting commands and example checks make the core easier to read, run and extend.

## 2026-12-28 · Return to the core

Preserved the complete former product in the named legacy branch and release tag. The active code now focuses on company news, stock observations, TypeSafe evidence filtering, a stock research desk and a basic landing page.

Removed exchange and odds integrations, wallet and token features, social collection, the screenshot analyzer, paper trading, their routes and unused frontend assets. Simplified the API to three read endpoints and an authenticated operator refresh. Collection and paid scoring remain disabled by default, with no scheduled cron entries.

The original Google News RSS parser, 1,528 company identities, validated TypeSafe transport, conditional Blob publication and paid-call reservation safeguards remain in the core. Evidence expires on reads after twelve hours. Developing signals require observed pre/post report data and cannot be inferred from missing measurements.

Earlier changes remain available through [the legacy project](docs/LEGACY.md).
