/** Persist transcripts (timestamped) into the storage directory. */
import fs from 'node:fs';
import path from 'node:path';
import type { RecCloudSegment } from './reccloud.ts';
import { info } from './log.ts';

export interface TranscriptMeta {
  sourceUrl: string;
  videoId: string | null;
  title: string;
  durationSec: number;
  language: string;
  sourceLanguage: string;
  targetLanguage: string;
  createdAt: string;
  reccloudTaskId: string;
}

export function msToSrtTs(ms: number): string {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`;
}

export function msToClock(ms: number): string {
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function buildSrt(segments: RecCloudSegment[]): string {
  return segments
    .map((seg, i) => {
      const speaker = seg.speaker ? ` [${seg.speaker}]` : '';
      return `${i + 1}\n${msToSrtTs(seg.start)} --> ${msToSrtTs(Math.max(seg.end, seg.start + 1))}\n${seg.text}${speaker}`;
    })
    .join('\n\n') + '\n';
}

export function buildTxt(segments: RecCloudSegment[]): string {
  return segments
    .map((seg) => {
      const ts = `[${msToClock(seg.start)} - ${msToClock(seg.end)}]`;
      const sp = seg.speaker ? `(${seg.speaker}) ` : '';
      return `${ts} ${sp}${seg.text}`;
    })
    .join('\n') + '\n';
}

export interface StoredTranscript {
  dir: string;
  srtPath: string;
  txtPath: string;
  rawPath: string;
  metaPath: string;
  segmentsPath: string;
}

export function storeTranscript(
  storageRoot: string,
  slug: string,
  meta: TranscriptMeta,
  segments: RecCloudSegment[],
  raw: unknown,
): StoredTranscript {
  const dir = path.join(storageRoot, slug);
  fs.mkdirSync(dir, { recursive: true });

  const srtPath = path.join(dir, 'transcript.srt');
  const txtPath = path.join(dir, 'transcript.txt');
  const rawPath = path.join(dir, 'reccloud_raw.json');
  const segmentsPath = path.join(dir, 'segments.json');
  const metaPath = path.join(dir, 'meta.json');

  fs.writeFileSync(srtPath, buildSrt(segments), 'utf-8');
  fs.writeFileSync(txtPath, buildTxt(segments), 'utf-8');
  fs.writeFileSync(rawPath, JSON.stringify(raw, null, 2), 'utf-8');
  fs.writeFileSync(segmentsPath, JSON.stringify(segments, null, 2), 'utf-8');
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');

  info('storage', `transcript written to ${dir} (${segments.length} segments)`);
  return { dir, srtPath, txtPath, rawPath, metaPath, segmentsPath };
}
