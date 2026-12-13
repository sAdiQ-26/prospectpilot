import { expect, test, type Page, type Request } from "@playwright/test";

const EXAMPLE = "VPs and Heads of Sales at B2B SaaS companies with 50-500 employees in the United States, excluding agencies";

function collectEvents(page: Page) {
  const events: { name: string; props: Record<string, unknown> }[] = [];
  page.on("request", (req: Request) => {
    if (req.url().endsWith("/api/events") && req.method() === "POST") {
      const body = req.postDataJSON() as { name: string; props: Record<string, unknown> };
      events.push({ name: body.name, props: body.props });
    }
  });
  return events;
}

async function search(page: Page, icp = EXAMPLE) {
  await page.getByLabel("Ideal customer profile").fill(icp);
  await page.getByRole("button", { name: "Find prospects" }).click();
}

test("shows a qualified lead on screen right after searching, before any upsell", async ({ page }, info) => {
  const events = collectEvents(page);
  await page.goto("/");
  await search(page);

  const heading = page.getByRole("heading", { name: /qualified lead/ });
  await expect(heading).toBeFocused();
  const firstLead = page.getByRole("checkbox", { name: /Add .* to shortlist/ }).first();
  await expect(firstLead).toBeInViewport();

  // The CTA sits after the list; it must not be counted as seen until it is on screen.
  const cta = page.getByTestId("upgrade-cta");
  await expect(cta).toBeAttached();
  if (info.project.name === "mobile") {
    await expect(cta).not.toBeInViewport();
    await page.waitForTimeout(500);
    expect(events.filter((e) => e.name === "upgrade_cta_viewed")).toHaveLength(0);
  }
  await cta.scrollIntoViewIfNeeded();
  await expect.poll(() => events.filter((e) => e.name === "upgrade_cta_viewed").length).toBe(1);

  // Demo data never links to a purchase page.
  await cta.getByRole("button", { name: "Yes, I'd buy credits" }).click();
  await expect(cta.getByRole("status")).toContainText("not counted as a live conversion");

  // No horizontal scrolling at this width.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("exports only the selected shortlist", async ({ page }) => {
  const events = collectEvents(page);
  await page.goto("/");
  await search(page);
  await page.getByRole("button", { name: "Select top 5" }).click();
  await expect(page.getByText("Shortlist: 5")).toBeVisible();

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export shortlist (CSV)" }).click()]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  const lines = Buffer.concat(chunks).toString("utf8").trim().split("\r\n");
  expect(lines[0]).toMatch(/^rank,fit_score,tier,eligibility/);
  expect(lines).toHaveLength(6);
  expect(lines.slice(1).every((l) => l.includes("SYNTHETIC DEMO DATA"))).toBe(true);
  // The client names the exported rows; it never claims counts (the server computes them).
  await expect.poll(() => (events.find((e) => e.name === "shortlist_exported")?.props.prospect_ids as string[] | undefined)?.length).toBe(5);
  expect(events.find((e) => e.name === "shortlist_exported")?.props).not.toHaveProperty("count");
});

test("a failed search clears the previous result and its actions", async ({ page }) => {
  await page.goto("/");
  await search(page);
  await expect(page.getByRole("button", { name: "Export shortlist (CSV)" })).toBeVisible();

  await search(page, "hello there friend, nice weather");
  await expect(page.getByRole("alert").filter({ hasText: "usable targeting criteria" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Export shortlist (CSV)" })).toHaveCount(0);
  await expect(page.getByTestId("upgrade-cta")).toHaveCount(0);
});

test("an input rejected before sending also clears the previous result and its actions", async ({ page }) => {
  await page.goto("/");
  await search(page);
  await expect(page.getByRole("button", { name: "Export shortlist (CSV)" })).toBeVisible();

  await search(page, "abc");
  await expect(page.getByRole("alert").filter({ hasText: "at least 10 characters" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Export shortlist (CSV)" })).toHaveCount(0);
  await expect(page.getByTestId("upgrade-cta")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Select top 5" })).toHaveCount(0);
});

test("replacing a job title leaves no hidden criteria from the old one", async ({ page }) => {
  await page.goto("/");
  await search(page, "CTOs in Berlin");
  await expect(page.getByRole("heading", { name: /qualified lead/ })).toBeFocused();

  await page.getByRole("button", { name: "Edit filters" }).click();
  await page.getByRole("button", { name: "Remove CTO" }).click();
  const titles = page.getByLabel("Job titles", { exact: true });
  await titles.fill("CFO");
  await titles.press("Enter");
  await page.getByRole("button", { name: "Re-run with these filters" }).click();
  await expect(page.getByText("Edited by you")).toBeVisible();

  const rows = page.locator("tr:visible, li:visible").filter({ has: page.getByRole("checkbox", { name: /to shortlist/ }) });
  await expect(rows.first()).toBeVisible();
  const texts = await rows.allTextContents();
  expect(texts.length).toBeGreaterThan(0);
  for (const t of texts) expect(t).not.toMatch(/Technology Officer|\bCTO\b/);
});

test("filters can be edited and re-run", async ({ page }) => {
  await page.goto("/");
  await search(page, "CTOs in Berlin");
  await expect(page.getByText("Berlin", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "Edit filters" }).click();
  // The open editor must fit narrow screens too.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByRole("button", { name: "Remove Berlin" }).click();
  const locations = page.getByLabel("Locations", { exact: true });
  await locations.fill("Munich");
  await locations.press("Enter");
  await page.getByRole("button", { name: "Re-run with these filters" }).click();

  await expect(page.getByText("Edited by you")).toBeVisible();
  await expect(page.getByText("Munich", { exact: true }).first()).toBeVisible();
  // The top-ranked lead now satisfies the edited, required location.
  const firstRow = page.locator("tr:visible, li:visible").filter({ has: page.getByRole("checkbox", { name: /to shortlist/ }) }).first();
  await expect(firstRow).toContainText("Munich");
});
