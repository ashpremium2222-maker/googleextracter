require('dotenv').config();
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const puppeteer = require('puppeteer');

const PORT = process.env.PORT || 3000;
const NAV_TIMEOUT_MS = 25000;
const RENDER_SETTLE_MS = 1500;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- In-flight de-duplication (per exact URL) --------------------------
// Backstop behind the frontend's own duplicate-submit guard: if two
// requests for the same link land close together, the second one waits on
// the first browser session instead of spinning up a second one.
const inFlight = new Map();

// ---- Rate limiting -------------------------------------------------------
// Headless browser loads are heavy, so keep this tighter than a plain API proxy.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'RATE_LIMITED',
    message: "You've hit the request limit for now. Please wait a few minutes and try again.",
  },
});
app.use('/api/', limiter);

// ---- One shared browser instance, reused across requests ---------------
let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
    }).catch((err) => {
      browserPromise = null; // allow retry on next request
      throw err;
    });
  }
  return browserPromise;
}

// ---- URL validation ------------------------------------------------------
const SHORT_LINK_HOSTS = new Set(['goo.gl', 'maps.app.goo.gl', 'g.page', 'app.goo.gl', 'share.google', 'g.co']);

function isLikelyGoogleMapsUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (SHORT_LINK_HOSTS.has(host)) return true;
  if (host.includes('google.')) {
    if (host.startsWith('maps.')) return true;
    if (u.pathname.startsWith('/maps')) return true;
    if (u.searchParams.has('cid')) return true;
  }
  return false;
}

// ---- Consent interstitial handling ---------------------------------------
// Google shows a cookie-consent page to fresh, cookie-less sessions in many
// regions. Pre-seed a consent cookie, and as a fallback click through the
// interstitial if it still appears.
async function seedConsentCookie(page) {
  await page.setCookie({
    name: 'CONSENT',
    value: 'YES+',
    domain: '.google.com',
    path: '/',
  });
}

async function dismissConsentIfPresent(page) {
  if (!/consent\.google\.com/.test(page.url())) return;
  try {
    const buttons = await page.$$('button');
    for (const btn of buttons) {
      const text = (await page.evaluate((el) => el.textContent || '', btn)).trim();
      if (/accept all|i agree|reject all/i.test(text)) {
        await btn.click();
        await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => {});
        break;
      }
    }
  } catch {
    // If the interstitial can't be dismissed, extraction will simply fail
    // downstream with a clear "couldn't read the page" error.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Core extraction: load the real page, read it off the DOM ----------
async function scrapePlace(url) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    await seedConsentCookie(page);

    await page.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT_MS });
    await dismissConsentIfPresent(page);

    const bodyTextEarly = await page.evaluate(() => document.body.innerText || '');
    if (/unusual traffic|automated queries|our systems have detected/i.test(bodyTextEarly)) {
      const err = new Error('Google is temporarily blocking automated page loads from this server. Please try again in a few minutes.');
      err.status = 429;
      throw err;
    }

    await page.waitForSelector('h1', { timeout: 15000 }).catch(() => {});
    await sleep(RENDER_SETTLE_MS); // let the client-side panel finish rendering

    const data = await page.evaluate(() => {
      function clean(str) {
        return str ? str.replace(/\s+/g, ' ').trim() : null;
      }

      // Business name: page heading first, meta tag as a fallback.
      let name = null;
      const h1 = document.querySelector('h1');
      if (h1 && h1.textContent.trim()) name = clean(h1.textContent);
      if (!name) {
        const ogTitle = document.querySelector('meta[property="og:title"]');
        if (ogTitle && ogTitle.content) name = clean(ogTitle.content);
      }

      // Phone: Maps renders the phone action as a button whose data-item-id
      // starts with "phone:tel:" and whose aria-label is "Phone: <number>".
      let phone = null;
      const phoneBtn = document.querySelector('button[data-item-id^="phone:tel:"]');
      if (phoneBtn) {
        const label = phoneBtn.getAttribute('aria-label') || '';
        phone = clean(label.replace(/^Phone:\s*/i, ''));
      }

      // Address: button with data-item-id="address", aria-label "Address: ...".
      let address = null;
      const addrBtn = document.querySelector('button[data-item-id="address"]');
      if (addrBtn) {
        const label = addrBtn.getAttribute('aria-label') || '';
        address = clean(label.replace(/^Address:\s*/i, ''));
      }

      // Website: anchor with data-item-id="authority" links straight to the site.
      let website = null;
      const webAnchor = document.querySelector('a[data-item-id="authority"]');
      if (webAnchor && webAnchor.href) website = webAnchor.href;

      // Rating / review count: look for aria-labels containing "stars" / "reviews".
      let rating = null;
      let reviewCount = null;

      const ratingEls = Array.from(document.querySelectorAll('[aria-label*="star"]'));
      for (const el of ratingEls) {
        const label = el.getAttribute('aria-label') || '';
        const m = label.match(/([\d.]+)\s+stars?/i);
        if (m) {
          rating = parseFloat(m[1]);
          break;
        }
      }

      const reviewEls = Array.from(document.querySelectorAll('[aria-label*="review"]'));
      for (const el of reviewEls) {
        const label = el.getAttribute('aria-label') || '';
        const m = label.match(/([\d,]+)\s+reviews?/i);
        if (m) {
          reviewCount = parseInt(m[1].replace(/,/g, ''), 10);
          break;
        }
      }

      // Fallback: Maps often shows "4.6(1,245)" as plain text near the title
      // when the aria-label pattern above doesn't match this locale's markup.
      if (rating === null || reviewCount === null) {
        const bodyText = document.body.innerText || '';
        const combo = bodyText.match(/([\d.]+)\s*\(([\d,]+)\)/);
        if (combo) {
          if (rating === null) rating = parseFloat(combo[1]);
          if (reviewCount === null) reviewCount = parseInt(combo[2].replace(/,/g, ''), 10);
        }
      }

      return { name, phone, address, website, rating, reviewCount };
    });

    if (!data.name) {
      const err = new Error("We couldn't find a single business listing on that page. Open the specific listing in Maps (not a search results list) and copy its link.");
      err.status = 404;
      throw err;
    }

    return {
      name: data.name,
      phones: data.phone ? [data.phone] : [],
      address: data.address || null,
      rating: Number.isFinite(data.rating) ? data.rating : null,
      reviewCount: Number.isFinite(data.reviewCount) ? data.reviewCount : null,
      website: data.website || null,
    };
  } finally {
    await page.close();
  }
}

// ---- Route -------------------------------------------------------------
app.post('/api/extract', async (req, res) => {
  const { url } = req.body || {};

  if (!url || typeof url !== 'string' || !url.trim()) {
    return res.status(400).json({ error: 'MISSING_URL', message: 'Paste a Google Maps or Business Profile link first.' });
  }

  const rawUrl = url.trim();
  if (!isLikelyGoogleMapsUrl(rawUrl)) {
    return res.status(400).json({
      error: 'INVALID_URL',
      message: "That doesn't look like a Google Maps or Business Profile link. Copy the link from the Share button on the listing and try again.",
    });
  }

  if (inFlight.has(rawUrl)) {
    try {
      const result = await inFlight.get(rawUrl);
      return res.json(result);
    } catch (err) {
      return sendPipelineError(res, err);
    }
  }

  const task = scrapePlace(rawUrl);
  inFlight.set(rawUrl, task);
  try {
    const result = await task;
    res.json(result);
  } catch (err) {
    sendPipelineError(res, err);
  } finally {
    inFlight.delete(rawUrl);
  }
});

function sendPipelineError(res, err) {
  if (err.name === 'TimeoutError' || /timeout/i.test(err.message || '')) {
    return res.status(504).json({ error: 'TIMEOUT', message: 'The page took too long to load. Please try again.' });
  }
  if (err.status === 404) {
    return res.status(404).json({ error: 'NOT_FOUND', message: err.message });
  }
  if (err.status === 429) {
    return res.status(429).json({ error: 'BLOCKED', message: err.message });
  }
  console.error('Extraction pipeline error:', err);
  return res.status(502).json({ error: 'SCRAPE_FAILED', message: "We couldn't read that page just now. Please try again." });
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Business Data Extractor running on http://localhost:${PORT}`);
});

process.on('SIGINT', async () => {
  if (browserPromise) {
    const browser = await browserPromise.catch(() => null);
    if (browser) await browser.close();
  }
  process.exit(0);
});
