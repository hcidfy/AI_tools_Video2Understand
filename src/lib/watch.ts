/**
 * Robust detection of a newly downloaded media file in a directory.
 * Polls for new media files, then waits for the file size to stabilise
 * (download finished) while ignoring partial temp files (.crdownload/.part/.tmp).
 */
import fs from 'node:fs';
import path from 'node:path';
import { info, warn, sleep } from './log.ts';
import { isMediaFile } from './config.mjs';

export interface WatchOptions {
  dir: string;
  startedAt: number; // ms epoch when the download was initiated
  timeoutMs?: number;
  pollMs?: number;
  stabilityChecks?: number;
  stabilityGapMs?: number;
  minSizeBytes?: number;
}

const PARTIAL_SUFFIXES = ['.crdownload', '.part', '.tmp', '.download', '.temp'];

export async function waitForDownload(opts: WatchOptions): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  const pollMs = opts.pollMs ?? 3000;
  const stabilityChecks = opts.stabilityChecks ?? 2;
  const stabilityGapMs = opts.stabilityGapMs ?? 4000;
  const minSize = opts.minSizeBytes ?? 100 * 1024;

  const deadline = Date.now() + timeoutMs;

  let candidate: string | null = null;
  let stableCount = 0;
  let lastSize = -1;

  info('watch', `watching ${opts.dir} for new media file...`);

  while (Date.now() < deadline) {
    let entries: string[];
    try {
      entries = fs.readdirSync(opts.dir);
    } catch {
      await sleep(pollMs);
      continue;
    }
    const isPartial = (n: string) => PARTIAL_SUFFIXES.some((s) => n.toLowerCase().endsWith(s));

    // 1) find the newest media file modified after the download was initiated
    // (mtime filter instead of a pre-snapshot so files saved by the browser or
    //  by our own fetch both qualify)
    if (!candidate) {
      const candidates = entries
        .filter((n) => isMediaFile(n) && !isPartial(n))
        .map((n) => ({ n, mtime: fs.statSync(path.join(opts.dir, n)).mtimeMs }))
        .filter((c) => c.mtime >= opts.startedAt - 5000)
        .sort((a, b) => b.mtime - a.mtime);
      if (candidates.length > 0) {
        candidate = candidates[0].n;
        const size = fs.statSync(path.join(opts.dir, candidate)).size;
        info('watch', `candidate file appeared: ${candidate} (${(size / 1048576).toFixed(1)} MB)`);
        lastSize = size;
        stableCount = 0;
      }
    }

    // 2) wait for size stability
    if (candidate) {
      const full = path.join(opts.dir, candidate);
      if (!fs.existsSync(full)) {
        candidate = null;
        continue;
      }
      const size = fs.statSync(full).size;
      if (size === lastSize) {
        stableCount++;
      } else {
        stableCount = 0;
        lastSize = size;
        if (stableCount === 0) info('watch', `still growing: ${candidate} (${(size / 1048576).toFixed(1)} MB)`);
      }
      if (stableCount >= stabilityChecks && lastSize >= minSize) {
        info('watch', `download complete: ${candidate} (${(lastSize / 1048576).toFixed(1)} MB)`);
        return full;
      }
      await sleep(stabilityGapMs);
    } else {
      await sleep(pollMs);
    }
  }

  throw new Error(`Timed out after ${Math.round(timeoutMs / 60000)} min waiting for download in ${opts.dir}`);
}
