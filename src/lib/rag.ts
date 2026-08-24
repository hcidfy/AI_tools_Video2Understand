/**
 * RAG knowledge builder.
 * Converts timestamped transcript segments into retrieval-ready knowledge:
 *  - knowledge.json : structured chunks (id, time range, speaker, text) with metadata
 *  - knowledge.md   : human/LLM-readable markdown with timestamps
 * Chunks are grouped by speaker runs and split at ~600 chars with ~100 char
 * overlap so an LLM/RAG retriever can pull contiguous, self-contained units.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RecCloudSegment } from './reccloud.ts';
import type { TranscriptMeta } from './storage.ts';
import { msToClock, msToSrtTs } from './storage.ts';
import { info } from './log.ts';

export interface KnowledgeChunk {
  id: string;
  start_ms: number;
  end_ms: number;
  start_ts: string;
  end_ts: string;
  speaker: string | null;
  text: string;
  char_count: number;
  tokens_est: number;
  seg_index: [number, number]; // inclusive segment range in source
}

export interface KnowledgeDoc {
  format: 'video-knowledge/v1';
  meta: {
    title: string;
    source_url: string;
    video_id: string | null;
    duration_sec: number;
    language: string;
    created_at: string;
    chunking: { target_chars: number; overlap_chars: number };
  };
  segment_count: number;
  full_text: string;
  chunks: KnowledgeChunk[];
}

const TARGET = 600;
const OVERLAP = 100;

interface CurChunk {
  segs: RecCloudSegment[];
  idxs: number[];
  chars: number;
}

export function buildKnowledge(
  segments: RecCloudSegment[],
  meta: TranscriptMeta,
  chunkTarget = TARGET,
  chunkOverlap = OVERLAP,
): KnowledgeDoc {
  const chunks: KnowledgeChunk[] = [];
  let cur: CurChunk = { segs: [], idxs: [], chars: 0 };

  const pushChunk = (c: CurChunk) => {
    if (!c.segs.length) return;
    const text = c.segs.map((s) => s.text.trim()).join('');
    const first = c.segs[0];
    const last = c.segs[c.segs.length - 1];
    const speaker = mostCommonSpeaker(c.segs);
    chunks.push({
      id: `chunk-${String(chunks.length + 1).padStart(3, '0')}`,
      start_ms: first.start,
      end_ms: last.end,
      start_ts: msToClock(first.start),
      end_ts: msToClock(last.end),
      speaker,
      text,
      char_count: text.length,
      tokens_est: Math.ceil(text.length / 1.6),
      seg_index: [c.idxs[0], c.idxs[c.idxs.length - 1]],
    });
  };

  const tailForOverlap = (c: CurChunk, maxChars: number): CurChunk => {
    const segs: RecCloudSegment[] = [];
    const idxs: number[] = [];
    let chars = 0;
    for (let i = c.segs.length - 1; i >= 0 && chars < maxChars; i--) {
      segs.unshift(c.segs[i]);
      idxs.unshift(c.idxs[i]);
      chars += c.segs[i].text.trim().length;
    }
    return { segs, idxs, chars };
  };

  segments.forEach((seg, i) => {
    if (!seg.text.trim()) return;
    if (cur.segs.length > 0 && cur.chars + seg.text.trim().length > chunkTarget) {
      pushChunk(cur);
      cur = tailForOverlap(cur, chunkOverlap);
    }
    cur.segs.push(seg);
    cur.idxs.push(i);
    cur.chars += seg.text.trim().length;
  });
  pushChunk(cur);

  const fullText = segments
    .filter((s) => s.text.trim())
    .map((s) => s.text.trim())
    .join('\n');
  const doc: KnowledgeDoc = {
    format: 'video-knowledge/v1',
    meta: {
      title: meta.title,
      source_url: meta.sourceUrl,
      video_id: meta.videoId,
      duration_sec: meta.durationSec,
      language: meta.language,
      created_at: meta.createdAt,
      chunking: { target_chars: chunkTarget, overlap_chars: chunkOverlap },
    },
    segment_count: segments.length,
    full_text: fullText,
    chunks,
  };
  return doc;
}

function mostCommonSpeaker(segs: RecCloudSegment[]): string | null {
  const counts = new Map<string, number>();
  for (const s of segs) {
    const key = s.speaker ?? '';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [k, v] of counts) {
    if (v > bestCount) {
      bestCount = v;
      best = k || null;
    }
  }
  return best;
}

export function buildKnowledgeMarkdown(doc: KnowledgeDoc): string {
  const lines: string[] = [];
  lines.push(`# ${doc.meta.title}`);
  lines.push('');
  lines.push(`- 来源: ${doc.meta.source_url}`);
  lines.push(`- 时长: ${doc.meta.duration_sec}s | 语言: ${doc.meta.language} | 分片数: ${doc.chunks.length}`);
  lines.push(`- 生成时间: ${doc.meta.created_at}`);
  lines.push('');
  for (const c of doc.chunks) {
    const sp = c.speaker ? ` **${c.speaker}**` : '';
    lines.push(`### [${c.start_ts} → ${c.end_ts}]${sp}`);
    lines.push('');
    lines.push(c.text);
    lines.push('');
  }
  return lines.join('\n');
}

export interface KnowledgeFiles {
  jsonPath: string;
  mdPath: string;
}

export function storeKnowledge(storageRoot: string, slug: string, doc: KnowledgeDoc): KnowledgeFiles {
  const dir = path.join(storageRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  const jsonPath = path.join(dir, 'knowledge.json');
  const mdPath = path.join(dir, 'knowledge.md');
  fs.writeFileSync(jsonPath, JSON.stringify(doc, null, 2), 'utf-8');
  fs.writeFileSync(mdPath, buildKnowledgeMarkdown(doc), 'utf-8');
  info('rag', `knowledge written: ${jsonPath} (${doc.chunks.length} chunks)`);
  return { jsonPath, mdPath };
}

export { msToSrtTs };
