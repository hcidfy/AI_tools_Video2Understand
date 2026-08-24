/**
 * Upload a local media file and produce a public HTTP URL that the RecCloud
 * backend can download.
 *
 * Strategy (configurable):
 *   - "uguu"    : anonymous upload to uguu.se (fast, no deps, ~128MB limit)
 *   - "tunnel"  : local HTTP server + cloudflared quick tunnel (any size,
 *                 needs bin/cloudflared.exe, first run downloads it)
 *   - "auto"    : uguu when file <= 128MB, otherwise tunnel
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { info, warn, sleep } from './log.ts';

const UGUU_MAX = 128 * 1024 * 1024; // uguu anonymous limit
const TUNNEL_BIN = path.resolve(import.meta.dirname, '../../bin/cloudflared.exe');

export interface UploadResult {
  url: string;
  method: 'uguu' | 'tunnel';
  cleanup: () => Promise<void>;
}

export async function uploadFile(filePath: string, mode: 'auto' | 'uguu' | 'tunnel'): Promise<UploadResult> {
  const size = fs.statSync(filePath).size;
  if (mode === 'auto') mode = size <= UGUU_MAX ? 'uguu' : 'tunnel';
  info('upload', `uploading ${path.basename(filePath)} (${(size / 1048576).toFixed(1)} MB) via ${mode}`);

  if (mode === 'uguu') {
    const r = await uploadUguu(filePath);
    return { url: r, method: 'uguu', cleanup: async () => {} };
  }
  return uploadViaTunnel(filePath);
}

async function uploadUguu(filePath: string): Promise<string> {
  const form = new FormData();
  form.append('files[]', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
  const res = await fetch('https://uguu.se/upload', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`uguu upload failed: HTTP ${res.status}`);
  const json = (await res.json()) as { files?: { url?: string }[]; errors?: string[] };
  if (json.errors?.length) throw new Error(`uguu upload error: ${json.errors.join('; ')}`);
  const url = json.files?.[0]?.url;
  if (!url) throw new Error('uguu upload returned no URL');
  info('upload', `uguu URL: ${url}`);
  return url;
}

async function ensureCloudflared(): Promise<string> {
  if (fs.existsSync(TUNNEL_BIN)) return TUNNEL_BIN;
  info('upload', 'cloudflared not found, downloading...');
  fs.mkdirSync(path.dirname(TUNNEL_BIN), { recursive: true });
  const tag = await latestCloudflaredTag();
  const dl = `https://github.com/cloudflare/cloudflared/releases/download/${tag}/cloudflared-windows-amd64.exe`;
  const res = await fetch(dl, { signal: AbortSignal.timeout(600000) });
  if (!res.ok) throw new Error(`cloudflared download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(TUNNEL_BIN, buf);
  info('upload', `cloudflared saved (${(buf.length / 1048576).toFixed(1)} MB)`);
  return TUNNEL_BIN;
}

async function latestCloudflaredTag(): Promise<string> {
  const res = await fetch('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', {
    headers: { 'User-Agent': 'video2understand' },
    signal: AbortSignal.timeout(30000),
  });
  const j = (await res.json()) as { tag_name?: string };
  return j.tag_name ?? '2025.10.0';
}

async function uploadViaTunnel(filePath: string): Promise<UploadResult> {
  const bin = await ensureCloudflared();
  const file = path.basename(filePath);
  const port = 19000 + Math.floor(Math.random() * 500);
  const ct = contentTypeFor(file);

  // 1) local static server with Range support
  const server = http.createServer((req, res) => {
    const stat = fs.statSync(filePath);
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m && m[1] ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
      res.writeHead(206, {
        'Content-Type': ct,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(filePath).pipe(res);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  // 2) spawn cloudflared quick tunnel
  const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate', '--protocol', 'quic'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buf = '';
  const urlPromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('tunnel URL not obtained within 60s')), 60000);
    proc.stderr.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
    proc.on('close', () => {
      clearTimeout(timer);
      reject(new Error(`cloudflared exited early: ${buf.slice(-500)}`));
    });
  });

  try {
    const url = await urlPromise;
    info('upload', `tunnel URL: ${url}`);
    // wait until the tunnel actually serves the file
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`${url}/${encodeURIComponent(file)}`, { method: 'HEAD', signal: AbortSignal.timeout(10000) });
        if (r.ok) break;
      } catch {}
      await sleep(2000);
    }
    const cleanup = async () => {
      proc.kill();
      await new Promise<void>((r) => server.close(() => r()));
    };
    return { url: `${url}/${encodeURIComponent(file)}`, method: 'tunnel', cleanup };
  } catch (e) {
    proc.kill();
    await new Promise<void>((r) => server.close(() => r()));
    throw e;
  }
}

function contentTypeFor(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
    '.flv': 'video/x-flv', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
    '.m4v': 'video/x-m4v', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
    '.wav': 'audio/wav', '.aac': 'audio/aac', '.flac': 'audio/flac',
  };
  return map[ext] ?? 'application/octet-stream';
}
