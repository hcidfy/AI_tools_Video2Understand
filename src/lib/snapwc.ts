/**
 * SnapWC browser-automated downloader (v3).
 *
 * Flow observed (probe): submit -> api.captcha/is_required (usually false) ->
 * api.parser/parse (encrypted) -> result section "下载链接已生成" renders
 * media items (video "Original MP4" + download button, cover image...).
 * The video download is a JS-triggered button (use_iframe_download), so we
 * capture the media stream at the network layer and also listen for classic
 * download events and popups.
 */
import { chromium, type Browser, type BrowserContext, type Page, type Download, type Response } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { info, warn } from './log.ts';

export interface SnapWcResult {
  filePath: string;
  title: string | null;
  method: 'snapwc';
  /** Public media URL captured during the session (usable by RecCloud). */
  mediaUrl?: string;
}

export interface SnapWcOptions {
  pageUrl: string;
  downloadDir: string;
  parseTimeoutSec?: number;
  headless?: boolean;
}

const MEDIA_RE = /\.(mp4|webm|mkv|m4s|flv|mov|m4a|mp3|aac)(\?|$)/i;
const CDN_RE = /(upos-|bilivideo\.com|hdslb\.com\/bfs\/stream|akamaized|googlevideo\.com|snapwc\.com)/i;

export async function downloadFromSnapwc(url: string, opts: SnapWcOptions): Promise<SnapWcResult> {
  const parseTimeoutMs = (opts.parseTimeoutSec ?? 90) * 1000;
  let browser: Browser | null = null;
  let ctx: BrowserContext | null = null;
  let page: Page | null = null;

  try {
    browser = await chromium.launch({
      headless: opts.headless ?? true,
      args: ['--disable-blink-features=AutomationControlled'],
    });
    ctx = await browser.newContext({
      acceptDownloads: true,
      locale: 'zh-CN',
      viewport: { width: 1366, height: 900 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    });
    page = await ctx.newPage();

    const mediaUrls: string[] = [];
    const mediaResponses: { url: string; contentType: string; status: number }[] = [];

    page.on('response', async (r: Response) => {
      try {
        const u = r.url();
        const ct = r.headers()['content-type'] ?? '';
        if (/^(video|audio)\//.test(ct) || (MEDIA_RE.test(u) && CDN_RE.test(u))) {
          mediaResponses.push({ url: u, contentType: ct, status: r.status() });
          info('snapwc', `media response ${r.status()} ${ct} ${u.slice(0, 150)}`);
        }
      } catch {}
    });

    info('snapwc', `opening ${opts.pageUrl}`);
    await page.goto(opts.pageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);

    // fill the URL input (skip readonly widgets like the language selector)
    const input = page
      .locator('input[type="text"]:not([readonly]):not([disabled]), input:not([type]):not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled])')
      .first();
    await input.waitFor({ state: 'visible', timeout: 20000 });
    await input.fill(url);
    await page.waitForTimeout(500);

    // submit
    const submitBtn = page.locator('button', { hasText: /获取下载链接|解析|Download|Parse/ }).first();
    if (await submitBtn.count()) {
      info('snapwc', 'clicking submit button');
      await submitBtn.click();
    } else {
      await input.press('Enter');
    }

    // wait for result ("下载链接已生成") — server lag can be ~30s
    info('snapwc', `waiting for parse result (up to ${opts.parseTimeoutSec}s)...`);
    const start = Date.now();
    let clicked = false;
    let clickErr: string | null = null;
    let videoTitle: string | null = null;

    while (Date.now() - start < parseTimeoutMs) {
      const ready = await page.getByText('下载链接已生成').count().catch(() => 0);

      if (!clicked && (ready > 0 || mediaResponses.length > 0)) {
        clicked = true;
        if (!videoTitle) videoTitle = await extractTitle(page);
        info('snapwc', `result ready${videoTitle ? `, title: ${videoTitle}` : ''}, clicking video download button`);
        clickErr = await clickVideoDownload(page);
      }

      // 1) classic download event
      const dl = await waitDownloadEvent(page, 3000);
      if (dl) {
        const dest = path.join(opts.downloadDir, dl.suggestedFilename() ?? `video_${Date.now()}.mp4`);
        info('snapwc', `saving download -> ${dest}`);
        await dl.saveAs(dest);
        if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
          return { filePath: dest, title: dl.suggestedFilename(), method: 'snapwc', mediaUrl: mediaResponses[0]?.url };
        }
      }

      // 2) popup opened with media?
      const saved = await tryCapturePopup(ctx, opts.downloadDir);
      if (saved) return saved;

      // 3) media stream captured at network layer -> fetch it
      if (mediaResponses.length > 0) {
        const m = mediaResponses.find((x) => /^(video|audio)\//.test(x.contentType)) ?? mediaResponses[0];
        info('snapwc', `fetching captured media: ${m.url.slice(0, 150)}`);
        const fetched = await fetchMedia(ctx, m.url, opts.downloadDir, videoTitle);
        if (fetched) return { ...fetched, mediaUrl: m.url };
      }

      // 4) iframe with media src appeared?
      const iframeSrc = await page
        .locator('iframe')
        .evaluateAll((fs) => fs.map((f) => (f as HTMLIFrameElement).src).filter((s) => s && /^https?:/.test(s)))
        .catch(() => [] as string[]);
      for (const s of iframeSrc) {
        if (MEDIA_RE.test(s)) {
          info('snapwc', `media iframe src: ${s.slice(0, 150)}`);
          const fetched = await fetchMedia(ctx, s, opts.downloadDir);
          if (fetched) return { ...fetched, mediaUrl: s };
        }
      }

      if (clicked && Date.now() - start > Math.min(parseTimeoutMs, 60000)) {
        // retry the click once in case the first click hit a stale element
        clicked = false;
        info('snapwc', 'retrying video download click');
      }

      await page.waitForTimeout(2500);
    }

    throw new Error(`snapwc: parse timed out after ${opts.parseTimeoutSec}s (last: ${clickErr ?? 'no result section'})`);
  } finally {
    if (page) await page.close().catch(() => {});
    if (ctx) await ctx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

async function extractTitle(page: Page): Promise<string | null> {
  try {
    const text = await page.evaluate(() => document.body.innerText);
    const marker = text.indexOf('选择您想要的格式和质量');
    if (marker < 0) return null;
    const rest = text.slice(marker + '选择您想要的格式和质量'.length).trim();
    const line = rest.split('\n').find((l) => l.trim().length > 2 && !/^(image|图片|movie|下载)/.test(l.trim()));
    return line ? line.trim().slice(0, 100) : null;
  } catch {
    return null;
  }
}

async function clickVideoDownload(page: Page): Promise<string | null> {
  try {
    // the video download button: contains 下载 but not 获取 (submit) / 封面 (cover)
    const btn = page
      .locator('button')
      .filter({ hasText: '下载' })
      .filter({ hasNotText: /获取|封面|插件/ })
      .first();
    if (await btn.count()) {
      info('snapwc', `clicking: "${(await btn.innerText()).slice(0, 40).replace(/\s+/g, ' ')}"`);
      await btn.click({ timeout: 10000 });
      return null;
    }
    return 'video download button not found';
  } catch (e) {
    return (e as Error).message;
  }
}

async function waitDownloadEvent(page: Page, timeoutMs: number): Promise<Download | null> {
  try {
    return await page.waitForEvent('download', { timeout: timeoutMs });
  } catch {
    return null;
  }
}

async function tryCapturePopup(ctx: BrowserContext, downloadDir: string): Promise<SnapWcResult | null> {
  const pages = ctx.pages();
  for (const p of pages) {
    const u = p.url();
    if (!u || u.startsWith('about:') || u.includes('snapwc.com')) continue;
    if (MEDIA_RE.test(u)) {
      info('snapwc', `popup with media URL: ${u.slice(0, 150)}`);
      const fetched = await fetchMedia(ctx, u, downloadDir);
      if (fetched) {
        await p.close().catch(() => {});
        return { ...fetched, mediaUrl: u };
      }
    }
    // html popup: look for a <video>
    try {
      const v = await p.locator('video').first().getAttribute('src').catch(() => null);
      const vc = await p.locator('video').first().getAttribute('currentSrc').catch(() => null);
      const vs = v || vc;
      if (vs && /^https?:/.test(vs)) {
        info('snapwc', `popup video src: ${vs.slice(0, 150)}`);
        const fetched = await fetchMedia(ctx, vs, downloadDir);
        if (fetched) {
          await p.close().catch(() => {});
          return { ...fetched, mediaUrl: vs };
        }
      }
    } catch {}
  }
  return null;
}

async function fetchMedia(
  ctx: BrowserContext,
  mediaUrl: string,
  downloadDir: string,
  title?: string | null,
): Promise<SnapWcResult | null> {
  if (!/^https?:\/\//i.test(mediaUrl)) return null;
  try {
    info('snapwc', 'fetching media via browser context (referer preserved)');
    const resp = await ctx.request.get(mediaUrl, { timeout: 300000 });
    if (!resp.ok()) {
      warn('snapwc', `media GET -> ${resp.status()}`);
      return null;
    }
    let name = decodeURIComponent(mediaUrl.split('/').pop()?.split('?')[0] ?? `video_${Date.now()}.mp4`);
    if (title && /\.(mp4|webm|mkv|flv|mov|m4a|mp3|m4s)$/i.test(name)) {
      const ext = path.extname(name);
      const safeTitle = title.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/_+/g, '_').slice(0, 80);
      name = `${safeTitle} - Original${ext}`;
    }
    const dest = path.join(downloadDir, name);
    const buf = await resp.body();
    if (buf.length < 1000) {
      warn('snapwc', `media body too small (${buf.length} B)`);
      return null;
    }
    fs.writeFileSync(dest, buf);
    info('snapwc', `media saved -> ${dest} (${(buf.length / 1048576).toFixed(1)} MB)`);
    return { filePath: dest, title: name, method: 'snapwc' };
  } catch (e) {
    warn('snapwc', `media fetch failed: ${(e as Error).message}`);
    return null;
  }
}
