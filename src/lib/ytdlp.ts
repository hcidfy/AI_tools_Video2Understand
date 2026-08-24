/** yt-dlp fallback downloader (used only when snapwc fails to produce a file). */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { info, warn } from './log.ts';

export async function downloadWithYtDlp(url: string, downloadDir: string): Promise<string> {
  const outTmpl = path.join(downloadDir, '%(title)s.%(ext)s');
  // Prefer a single combined stream to avoid needing ffmpeg for merging.
  const args = [
    '-f', 'b[ext=mp4]/b',  // best single-file mp4, else best single file
    '--no-playlist',
    '--no-warnings',
    '-o', outTmpl,
    '--newline',
    url,
  ];
  info('ytdlp', `running: yt-dlp ${args.slice(0, -1).join(' ')}`);

  const child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
    const line = d.toString().trim();
    if (/\[download\]\s+\d+\.\d+%/.test(line)) process.stdout.write(`\r${line.slice(0, 100)}`);
  });
  child.stdout.on('data', () => {});

  const killTimer = setTimeout(() => {
    child.kill();
  }, 30 * 60 * 1000);

  const code: number = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(killTimer);
  if (code !== 0) {
    throw new Error(`yt-dlp failed (exit ${code}): ${stderr.slice(-800)}`);
  }
  // yt-dlp prints the destination path on success
  const m = stderr.match(/(?:Destination|已经存在|has already been downloaded):\s*(.+)$/m);
  const dest = m ? m[1].trim() : null;
  if (!dest) {
    const newest = await findNewestMedia(downloadDir);
    if (newest) return newest;
    throw new Error('yt-dlp finished but no output file found');
  }
  info('ytdlp', `saved -> ${dest}`);
  return dest;
}

async function findNewestMedia(dir: string): Promise<string | null> {
  const fs = await import('node:fs');
  const exts = new Set(['.mp4', '.mkv', '.webm', '.flv', '.mov', '.m4v']);
  try {
    const files = fs
      .readdirSync(dir)
      .filter((n) => exts.has(path.extname(n).toLowerCase()))
      .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    return files.length ? path.join(dir, files[0].n) : null;
  } catch {
    return null;
  }
}
