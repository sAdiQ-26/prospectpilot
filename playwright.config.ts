import { defineConfig, devices } from "@playwright/test";

/**
 * Browser smoke tests against a production build.
 *   npm run build && npm run test:e2e
 * Locally this uses the installed Google Chrome (no browser download).
 * CI sets PLAYWRIGHT_BROWSER=chromium after `npx playwright install chromium`.
 */
const PORT = 3200;
const channel = process.env.PLAYWRIGHT_BROWSER === "chromium" ? undefined : "chrome";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 30_000,
  fullyParallel: false,
  retries: 0,
  reporter: "list",
  use: { baseURL: `http://localhost:${PORT}`, channel, trace: "retain-on-failure" },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], channel, viewport: { width: 390, height: 844 } } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], channel, viewport: { width: 1440, height: 900 } } },
  ],
  webServer: {
    command: `npx next start --port ${PORT}`,
    url: `http://localhost:${PORT}/api/status`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: { SEARCH_RATE_LIMIT_PER_MINUTE: "500", EVENTS_RATE_LIMIT_PER_MINUTE: "2000" },
  },
});
