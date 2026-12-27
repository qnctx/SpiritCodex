const { defineConfig, devices } = require('@playwright/test');
const baseURL = `http://127.0.0.1:${process.env.PORT || 4173}`;

const channel = process.env.SPIRIT_BROWSER || 'msedge';
if (!['msedge', 'chrome', 'chromium'].includes(channel)) {
  throw Error('Use SPIRIT_BROWSER=msedge, chrome or chromium');
}

module.exports = defineConfig({
  metadata: { browserChannel: channel },
  // This file uses node:test. Loading it from Playwright also runs it during --list.
  testIgnore: '**/spirit-codex-battle-motion.test.cjs',
  testDir: './tests/playable',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  reporter: 'line',
  use: {
    baseURL,
    browserName: 'chromium',
    channel,
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node tests/playable/server.js',
    url: `${baseURL}/playable/spirit-codex.html`,
    reuseExistingServer: false,
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1366, height: 768 } } },
    { name: 'tablet', use: { viewport: { width: 1024, height: 768 } } },
    { name: 'mobile', use: { ...devices['iPhone 13'], viewport: { width: 390, height: 844 } } },
    { name: 'compact', use: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true } },
  ],
});
