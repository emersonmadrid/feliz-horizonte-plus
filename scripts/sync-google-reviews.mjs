import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT, 'data', 'google-reviews.json');
const HTML_PATH = path.join(ROOT, 'index.html');

const MAPS_URL =
  'https://www.google.com/maps/place/Consultorio+Psicol%C3%B3gico+Feliz+Horizonte/@-12.2087481,-76.9377239,17z/data=!3m1!4b1!4m6!3m5!1s0xab85082ef3d58fb:0xabf6c226ed94cc58!8m2!3d-12.2087534!4d-76.935149!16s%2Fg%2F11xkhdl55d?hl=es';

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatAuthorName(name) {
  const clean = String(name || '').trim();
  if (!clean) return 'Paciente verificado';
  // Convert ALL-CAPS Google names into clean Title Case for visual consistency
  if (clean === clean.toUpperCase()) {
    return clean
      .toLowerCase()
      .replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  }
  return clean;
}

function renderStars(count) {
  const n = Math.max(1, Math.min(5, Math.round(Number(count) || 5)));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

function renderReviewCards(reviews) {
  return reviews
    .slice(0, 3)
    .map((rev) => {
      const n = Math.max(1, Math.min(5, Math.round(Number(rev.stars) || 5)));
      const stars = renderStars(n);
      const text = escapeHtml(rev.text.replace(/\s*…\s*$/, '').trim());
      const author = escapeHtml(formatAuthorName(rev.author));
      const meta = escapeHtml(rev.time ? `${rev.time} · Google Maps` : 'Google Maps');
      return `                    <article class="rev-card">
                        <div>
                            <div class="rev-stars" aria-label="${n} estrellas">${stars}</div>
                            <p class="rev-body">
                                "${text}"
                            </p>
                        </div>
                        <div class="rev-who">
                            <strong>${author}</strong>
                            <span>${meta}</span>
                        </div>
                    </article>`;
    })
    .join('\n\n');
}

function applyDataToHtml(data) {
  let html = fs.readFileSync(HTML_PATH, 'utf8');
  const ratingStr = data.ratingFormatted || Number(data.rating).toFixed(1);
  const countNum = Number(data.reviewCount);

  // 1. Update Schema.org aggregateRating
  html = html.replace(
    /("@type":\s*"AggregateRating",\s*"ratingValue":\s*")[^"]+(",\s*"reviewCount":\s*")\d+(")/,
    `$1${ratingStr}$2${countNum}$3`
  );

  // 2. Update Hero Google pill
  html = html.replace(
    /(<span class="google-pill" id="heroGooglePill">\s*<span class="star-amber">)★\s*[\d.]+(<\/span>\s*<span>)[^<]*(<\/span>\s*<\/span>)/,
    `$1★ ${ratingStr}$2${countNum} reseñas en Google · Perú$3`
  );

  // 3. Update Reviews section Google pill
  html = html.replace(
    /(<span class="google-pill" id="reviewsGooglePill"[^>]*>\s*<span class="star-amber">)★\s*[\d.]+(<\/span>\s*)[^<]*(<\/span>)/,
    `$1★ ${ratingStr}$2${countNum} reseñas reales en Google Maps$3`
  );

  // 4. Update Review cards between markers
  const cardsBlock = renderReviewCards(data.reviews);
  const markerRegex = /(<!-- GOOGLE_REVIEWS_START -->)[\s\S]*?(<!-- GOOGLE_REVIEWS_END -->)/;
  if (!markerRegex.test(html)) {
    throw new Error('Markers GOOGLE_REVIEWS_START / GOOGLE_REVIEWS_END not found in index.html');
  }
  html = html.replace(markerRegex, `$1\n${cardsBlock}\n                $2`);

  fs.writeFileSync(HTML_PATH, html, 'utf8');
  console.log(`Updated index.html: ${ratingStr} ★ (${countNum} reviews, ${Math.min(3, data.reviews.length)} cards).`);
}

async function scrapeGoogleMaps() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      locale: 'es-419',
      viewport: { width: 1280, height: 900 },
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    await page.goto(MAPS_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });

    // Accept Google consent screen if shown (EU/datacenter IPs)
    const acceptBtn = page.locator('button:has-text("Aceptar todo"), button:has-text("Accept all")').first();
    if (await acceptBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await acceptBtn.click();
      await page.waitForLoadState('domcontentloaded');
    }

    await page.waitForSelector('h1', { timeout: 20000 });
    await page.waitForSelector('[data-review-id]', { timeout: 15000 }).catch(() => {});

    // Expand truncated reviews if button is present
    await page.evaluate(() => {
      document.querySelectorAll('button.w8nwRe').forEach((btn) => btn.click());
    });
    await page.waitForTimeout(600);

    const scraped = await page.evaluate(() => {
      const bodyText = document.body.innerText || '';
      const ratingMatch = bodyText.match(/(\d[.,]\d)\s*\n?\s*\((\d+)\)/);
      const rating = ratingMatch ? parseFloat(ratingMatch[1].replace(',', '.')) : null;
      const reviewCount = ratingMatch ? parseInt(ratingMatch[2], 10) : null;

      const reviewEls = Array.from(document.querySelectorAll('[data-review-id]'));
      const reviews = [];
      const seen = new Set();
      for (const el of reviewEls) {
        const id = el.getAttribute('data-review-id');
        if (!id || seen.has(id)) continue;
        const author = el.querySelector('.d4r55')?.innerText?.trim() || '';
        const starsLabel =
          el.querySelector('[role="img"][aria-label*="estrella"], [role="img"][aria-label*="star"]')?.getAttribute('aria-label') || '';
        const starsMatch = starsLabel.match(/\d+/);
        const stars = starsMatch ? parseInt(starsMatch[0], 10) : 5;
        const time = el.querySelector('.rsqaWe')?.innerText?.trim() || '';
        const text = el.querySelector('.wiI7pd')?.innerText?.trim() || '';
        if (author && text && text.length >= 15) {
          seen.add(id);
          reviews.push({ id, author, stars, time, text });
        }
      }
      return { rating, reviewCount, reviews };
    });

    return scraped;
  } finally {
    await browser.close();
  }
}

async function main() {
  const existing = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
  const applyOnly = process.argv.includes('--apply-only');

  if (applyOnly) {
    applyDataToHtml(existing);
    return;
  }

  let scraped;
  try {
    scraped = await scrapeGoogleMaps();
  } catch (err) {
    console.warn(`Google Maps scrape skipped cleanly (${err.message}). Keeping existing verified data.`);
    return;
  }

  if (
    !scraped ||
    !scraped.rating ||
    scraped.rating < 4.0 ||
    scraped.rating > 5.0 ||
    !scraped.reviewCount ||
    scraped.reviewCount < 1
  ) {
    console.warn('Incomplete or blocked response from Google Maps. Keeping existing verified data untouched.');
    return;
  }

  // Merge new reviews at the front, preserving existing reviews by ID or author+text
  const merged = [...(scraped.reviews || [])];
  for (const prev of existing.reviews || []) {
    const dup = merged.some(
      (r) => r.id === prev.id || (r.author.toLowerCase() === prev.author.toLowerCase() && r.text === prev.text)
    );
    if (!dup) merged.push(prev);
  }

  const nextData = {
    ...existing,
    rating: scraped.rating,
    ratingFormatted: scraped.rating.toFixed(1),
    reviewCount: Math.max(scraped.reviewCount, 1),
    updatedAt: new Date().toISOString(),
    reviews: merged.slice(0, 12),
  };

  const changed =
    nextData.ratingFormatted !== existing.ratingFormatted ||
    nextData.reviewCount !== existing.reviewCount ||
    JSON.stringify(nextData.reviews) !== JSON.stringify(existing.reviews);

  if (!changed) {
    console.log('No new Google Maps changes detected.');
    return;
  }

  fs.writeFileSync(DATA_PATH, JSON.stringify(nextData, null, 2) + '\n', 'utf8');
  applyDataToHtml(nextData);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
