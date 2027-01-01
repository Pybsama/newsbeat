import { test, expect } from "@playwright/test";

test("the public playground matches locally and explains simulated news signals", async ({
  page,
  baseURL,
}) => {
  const unexpected: string[] = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(baseURL!).origin || url.pathname.startsWith("/api/")) {
      unexpected.push(url.toString());
      return route.abort();
    }
    return route.continue();
  });
  await page.goto("/playground");
  const matches = page.getByRole("status", { name: "Company matches" });
  const choose = (headline: string) =>
    page
      .getByRole("button")
      .filter({ has: page.getByText(headline, { exact: true }) })
      .click();
  await choose("Apple raises guidance after strong iPhone sales");
  await expect(matches).toContainText("AAPL");
  await choose("Apple juice maker raises guidance after strong sales");
  await expect(matches).toHaveText("No company match");
  await choose("Microsoft and NVIDIA expand cloud partnership");
  await expect(matches).toContainText("MSFT");
  await expect(matches).toContainText("NVDA");
  const input = page.getByRole("textbox", { name: /Headline/ });
  await input.fill("   ");
  const run = page.getByRole("button", { name: "Match headline" });
  await expect(run).toBeDisabled();
  await expect(matches).not.toContainText("MSFT");
  await input.fill("Ford recalls trucks after a safety review");
  await run.press("Enter");
  await expect(matches).toContainText("F · Ford");
  const signal = page.getByRole("status", { name: "Signal explanation" });
  await expect(signal).toContainText("Early watch");
  for (const [label, expected, scenario] of [
    ["Spike and reversal", "earlier 1% move", "reversal"],
    ["Price drop", "Market move", "move"],
    ["Missing baseline", "can’t measure", "missing"],
    ["Repeat news", "novelty", "repeat"],
    ["Quiet price", "Early watch", "quiet"],
  ]) {
    await page.getByRole("button", { name: new RegExp(label) }).click();
    await expect(signal).toContainText(expected);
    await expect(signal.locator("code")).toHaveText("npm run demo -- --scenario " + scenario);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  }
  await expect(page.getByRole("link", { name: /Report a mismatch/ })).toHaveAttribute(
    "href",
    "https://github.com/thepeternemec/newsbeat/issues/new?template=headline_example.yml",
  );
  await expect(page.getByRole("link", { name: /Add a test/ })).toHaveAttribute(
    "href",
    "https://github.com/thepeternemec/newsbeat/edit/main/examples/headlines.json",
  );
  expect(unexpected).toEqual([]);
});
