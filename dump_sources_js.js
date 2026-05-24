// dump_sources_js.js
// Usage: node dump_sources_js.js <url> <out_dir>

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const sleep = ms => new Promise(r => setTimeout(r, ms));
function safePath(p) {
  return p.replace(/^https?:\/\//, '').replace(/[^a-zA-Z0-9._\-\/]/g, '_').replace(/\/+/g, '/');
}
function isJsUrl(u) {
  try { return /\.js($|\?)/i.test(new URL(u).pathname); } catch { return false; }
}
function isWbCdn(u) {
  try {
    const { hostname, pathname } = new URL(u);
    return /static-basket.*\.wbbasket\.ru$/.test(hostname) && /\.js($|\?)/i.test(pathname);
  } catch { return false; }
}

// Ждать “тишину” сети + стабилизацию DOM
async function waitForSettle(page, { quietMs = 5000, maxMs = 180000, pollMs = 400, autoscroll = true } = {}) {
  let inflight = 0, lastNet = Date.now(), lastDom = Date.now();
  const onReq = () => { inflight++; lastNet = Date.now(); };
  const onFin = () => { if (inflight > 0) inflight--; lastNet = Date.now(); };
  const onFail = () => { if (inflight > 0) inflight--; lastNet = Date.now(); };

  page.on('request', onReq);
  page.on('requestfinished', onFin);
  page.on('requestfailed', onFail);

  let prev = await page.evaluate(() => ({
    h: document.documentElement.scrollHeight,
    s: document.scripts.length
  }));
  const t0 = Date.now(), scrollEvery = 900;
  let lastScroll = 0;

  while (Date.now() - t0 < maxMs) {
    if (autoscroll && Date.now() - lastScroll > scrollEvery) {
      try { await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); } catch {}
      lastScroll = Date.now();
    }
    const cur = await page.evaluate(() => ({
      h: document.documentElement.scrollHeight,
      s: document.scripts.length
    }));
    if (cur.h !== prev.h || cur.s !== prev.s) {
      prev = cur;
      lastDom = Date.now();
    }
    const netQuiet = inflight === 0 && (Date.now() - lastNet) >= quietMs;
    const domQuiet = (Date.now() - lastDom) >= quietMs;
    if (netQuiet && domQuiet) break;
    await sleep(pollMs);
  }

  page.off('request', onReq);
  page.off('requestfinished', onFin);
  page.off('requestfailed', onFail);
}

(async () => {
  const url = process.argv[2];
  const outDir = process.argv[3] || './sources_dump';
  if (!url) {
    console.error('Usage: node dump_sources_js.js <url> <out_dir>');
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  // const chromePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

  // ВАЖНО: это папка профиля, из которой Chrome будет брать cookies/localStorage/sessionStorage.
  const profileDir = "C:\\Users\\pizpotli\\Desktop\\landing\\puppeteer_profile";

  const browser = await puppeteer.launch({
    headless: false,
    executablePath: chromePath,
    userDataDir: profileDir,
    args: [
      '--no-sandbox',
      '--disable-blink-features=AutomationControlled'
    ]
  });

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8' });
  page.setDefaultNavigationTimeout(0);
  page.setDefaultTimeout(0);

  const client = await page.target().createCDPSession();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Network.enable', {
    maxResourceBufferSize: 100 * 1024 * 1024,
    maxTotalBufferSize: 200 * 1024 * 1024
  });

  // сбор всех ответов
  const responses = new Map(); // requestId -> meta
  const byUrl = new Map();     // url -> lastMeta
  let sawAntibot = false;

  client.on('Network.responseReceived', ev => {
    const { requestId, response } = ev;
    const meta = {
      url: response.url,
      mime: (response.mimeType || '').toLowerCase(),
      status: response.status,
      body: null,
      base64: false
    };
    responses.set(requestId, meta);
    byUrl.set(meta.url, meta);
    if (/__wbaas\/challenges\/antibot/.test(meta.url)) sawAntibot = true;
  });

  client.on('Network.loadingFinished', async ev => {
    const meta = responses.get(ev.requestId);
    if (!meta) return;
    try {
      const body = await client.send('Network.getResponseBody', { requestId: ev.requestId });
      meta.body = body.body;
      meta.base64 = !!body.base64Encoded;
    } catch { /* тело может быть недоступно — ок */ }
  });

  try {
    // 1) заходим на главную — реже ловим редиректы
    console.log('Bootstrap: https://wildberries.ru');
    try { await page.goto('https://wildberries.ru', { waitUntil: 'domcontentloaded', timeout: 0 }); } catch (e) { console.warn('bootstrap goto:', e.message); }
    await sleep(1200);

    // 2) идём к целевой
    console.log('Opening:', url);
    try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 0 }); } catch (e) { console.warn('target goto:', e.message); }

    // 3) если видим антибот — ждём появления CDN-скриптов (до 180 секунд)
    const startWait = Date.now();
    if (sawAntibot) {
      console.log('Antibot detected. If a challenge/modal is visible, close it or click "Продолжить". Waiting for CDN JS...');
      // параллельно имитируем активность
      (async () => {
        try {
          while (Date.now() - startWait < 180000) {
            await page.mouse.move(200 + Math.random()*200, 300 + Math.random()*200, { steps: 5 });
            await page.mouse.wheel({ deltaY: 200 + Math.random()*200 });
            await sleep(1200);
          }
        } catch {}
      })();

      try {
        await page.waitForResponse(
          r => {
            const u = r.url();
            return isWbCdn(u);
          },
          { timeout: 180000 }
        );
      } catch {
        console.warn('CDN JS did not appear within 180s — proceeding with whatever was captured.');
      }
    }

    // 4) даём странице устаканиться
    console.log('Waiting for network/DOM settle...');
    await waitForSettle(page, { quietMs: 6000, maxMs: 120000, autoscroll: true });

    // 5) сохраняем .js без дублей
    const savedSet = new Set();
    let saved = 0;

    for (const [, meta] of byUrl) {
      if (!meta.url) continue;
      const jsMime = meta.mime.includes('javascript') || meta.mime.includes('ecmascript');
      if (!jsMime && !isJsUrl(meta.url)) continue;
      if (savedSet.has(meta.url)) continue;
      if (meta.body == null) continue; // тела нет — пропускаем

      const fnameRaw = safePath(meta.url);
      const outPath = path.join(outDir, fnameRaw.endsWith('.js') ? fnameRaw : fnameRaw + '.js');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });

      if (meta.base64) fs.writeFileSync(outPath, Buffer.from(meta.body, 'base64'));
      else fs.writeFileSync(outPath, meta.body, 'utf8');

      console.log('[saved]', meta.url, '→', outPath);
      savedSet.add(meta.url);
      saved++;
    }

    // 6) плюс inline/blob
    const inlineBlob = await page.evaluate(() => {
      const res = [];
      document.querySelectorAll('script').forEach((s, i) => {
        if (!s.src) res.push({ kind: 'inline', idx: i, text: s.textContent || '' });
        else if (s.src.startsWith('blob:')) res.push({ kind: 'blob', idx: i, src: s.src });
      });
      return res;
    });

    if (inlineBlob.length) {
      let combined = '';
      for (const it of inlineBlob) {
        if (it.kind === 'inline') {
          const fn = path.join(outDir, `inline_script_${it.idx}.js`);
          fs.writeFileSync(fn, it.text, 'utf8');
          console.log('[saved inline]', fn);
          combined += `/* inline_script_${it.idx} */\n${it.text}\n\n/* --- next --- */\n\n`;
        } else if (it.kind === 'blob') {
          try {
            const blobText = await page.evaluate(async (burl) => {
              try { const resp = await fetch(burl); return await resp.text(); } catch { return null; }
            }, it.src);
            if (blobText) {
              const fn = path.join(outDir, `blob_script_${it.idx}.js`);
              fs.writeFileSync(fn, blobText, 'utf8');
              console.log('[saved blob]', fn);
              combined += `/* blob_script_${it.idx} */\n${blobText}\n\n`;
            } else {
              console.warn('blob fetch blocked:', it.src);
            }
          } catch (e) {
            console.warn('blob fetch error:', e.message);
          }
        }
      }
      fs.writeFileSync(path.join(outDir, 'inline_all.js'), combined, 'utf8');
    }

    console.log(`Done. Saved ~${saved} JS files to ${outDir}`);
    if (saved === 0 && sawAntibot) {
      console.log('Похоже, страница осталась на антибот-челлендже. Закрой модалку/челлендж в окне Chrome и запусти ещё раз.');
    }
  } catch (e) {
    console.error('Fatal:', e?.message || e);
  } finally {
    await browser.close();
  }
})();

