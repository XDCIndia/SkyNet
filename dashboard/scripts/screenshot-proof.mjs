import { chromium } from '@playwright/test';

async function capture() {
  const browser = await chromium.launch();
  const page = await browser.newPage();

  // 1. /stats page showing Gas Limit column
  await page.goto('https://skynet.xdcindia.com/stats', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=Gas Limit', { timeout: 20000 });
  await page.screenshot({ path: '/tmp/proof-stats-gaslimit.png', fullPage: false });
  console.log('captured /tmp/proof-stats-gaslimit.png');

  // 2. CI workflow file showing REQUIRED tests job
  await page.goto('https://raw.githubusercontent.com/XDCIndia/SkyNet/main/.github/workflows/ci.yml', {
    waitUntil: 'domcontentloaded',
  });
  await page.screenshot({ path: '/tmp/proof-ci-required.png', fullPage: true });
  console.log('captured /tmp/proof-ci-required.png');

  await browser.close();
}

capture().catch((err) => {
  console.error(err);
  process.exit(1);
});
