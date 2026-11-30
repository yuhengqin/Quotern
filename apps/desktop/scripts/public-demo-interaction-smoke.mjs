import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const [origin, output] = process.argv.slice(2);
if (!origin) throw new Error('Pass the URL of a running read-only demo.');
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.QUOTERN_TEST_BROWSER_EXECUTABLE });

try {
  for (const [width, colorScheme, reducedMotion] of [[1440, 'light', 'no-preference'], [390, 'dark', 'no-preference'], [320, 'light', 'reduce']]) {
    const page = await browser.newPage({ viewport: { width, height: width > 500 ? 900 : 740 }, colorScheme, reducedMotion, locale: 'en-US' });
    try {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin);
      await page.locator('.metric-reading').first().waitFor();
      assert.equal(new URL(page.url()).pathname, '/dashboard');
      assert.ok(await page.title());
      const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      assert.equal(await noOverflow(), true, 'dashboard fits ' + width);
      const filter = page.getByRole('button', { name: 'Filter agents' });
      await filter.click();
      await page.getByRole('option', { name: /Codex/i }).click();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '30D', exact: true }).click();
      await page.waitForFunction(() => !document.querySelector('.range-refresh[data-active]'));
      await filter.click();
      assert.equal(await page.getByRole('option', { name: /Codex/i }).getAttribute('aria-selected'), 'true');
      await page.keyboard.press('Escape');
      const share = page.getByRole('button', { name: 'Share', exact: true });
      await share.click();
      const dialog = page.getByRole('dialog');
      await dialog.locator('.share-card-face').waitFor();
      const next = dialog.getByRole('button', { name: 'Next card' });
      const previous = dialog.getByRole('button', { name: 'Previous card' });
      await next.waitFor();
      await next.click();
      await previous.click();
      assert.equal(await previous.isDisabled(), true);
      assert.equal(await noOverflow(), true, 'share fits ' + width);
      const frames = await page.evaluate(async () => {
        const byLabel = label => document.querySelector('[role=dialog] button[aria-label="' + label + '"]');
        const samples = [];
        let last;
        let toggles = 0;
        const tick = () => new Promise(resolve => requestAnimationFrame(resolve));
        for (let i = 0; i < 100; i++) {
          const now = await tick();
          if (last !== undefined) samples.push(now - last);
          last = now;
          if (i % 6 === 0) {
            byLabel(toggles % 2 === 0 ? 'Next card' : 'Previous card').click();
            toggles++;
          }
        }
        samples.sort((a, b) => a - b);
        const rounded = n => Math.round(n * 10) / 10;
        return { transitions: toggles, samples: samples.length, median: rounded(samples[49]), p95: rounded(samples[94]), max: rounded(samples.at(-1)), over50ms: samples.filter(n => n > 50).length };
      });
      assert.equal(await previous.isEnabled(), true, 'last repeated press selected the second card');
      if (reducedMotion === 'reduce') {
        assert.equal(await dialog.locator('.share-card-face').evaluate(e => getComputedStyle(e).animationName), 'none');
        assert.equal(await dialog.locator('.share-card-stack').first().evaluate(e => getComputedStyle(e).transitionDuration), '0s');
      }
      if (output) await page.screenshot({ path: join(output, 'share-' + width + '.png') });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Share', undefined, { timeout: 2500 });
      for (const route of ['sessions', 'pricing', 'performance', 'achievements']) {
        await page.locator('a[href^="/' + route + '"]:visible').first().click();
        await page.waitForURL(url => url.pathname === '/' + route);
        await page.locator('main').waitFor();
        assert.ok(await page.title());
        await page.goBack();
        await share.waitFor();
      }
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, colorScheme, reducedMotion, ...frames }));
    } finally { await page.context().close(); }
  }
} finally { await browser.close(); }
