/** Pipeline orchestrator: download -> detect -> upload -> transcribe -> store -> RAG. */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, sanitizeName } from './lib/config.mjs';
import { info, warn } from './lib/log.ts';
import { downloadFromSnapwc } from './lib/snapwc.ts';
import { downloadWithYtDlp } from './lib/ytdlp.ts';
import { waitForDownload } from './lib/watch.ts';
import { uploadFile } from './lib/upload.ts';
import { RecCloudClient, type RecCloudResult } from './lib/reccloud.ts';
import { storeTranscript, type TranscriptMeta } from './lib/storage.ts';
import { buildKnowledge, storeKnowledge } from './lib/rag.ts';

export interface PipelineInput {
  url: string;
  skipDownload?: boolean;
  explicitFile?: string; // used with skipDownload to pick a local file
  uploader?: 'auto' | 'uguu' | 'tunnel';
  language?: string;
  noSpeaker?: boolean;
  mediaUrl?: string; // public media URL captured by the downloader
}

export interface PipelineOutput {
  videoFile: string;
  uploadUrl: string;
  uploadMethod: 'uguu' | 'tunnel' | 'media-url';
  transcriptDir: string;
  knowledgeJson: string;
  knowledgeMd: string;
  segments: number;
  durationSec: number;
}

export function extractVideoId(url: string): string | null {
  const m = url.match(/(BV[0-9A-Za-z]{10})/) || url.match(/[?&]v=([\w-]{6,})/) || url.match(/youtu\.be\/([\w-]{6,})/);
  return m ? m[1] : null;
}

export async function runPipeline(input: PipelineInput): Promise<PipelineOutput> {
  const cfg = loadConfig();
  const t0 = Date.now();
  info('pipeline', `start: ${input.url}`);

  // ---------- 1. download ----------
  let videoFile: string | null = input.explicitFile ?? null;
  let mediaUrl: string | null = input.mediaUrl ?? null;
  let downloadStart = t0;

  if (!input.skipDownload) {
    try {
      const r = await downloadFromSnapwc(input.url, {
        pageUrl: cfg.snapwc.pageUrl,
        downloadDir: cfg.paths.downloadDir,
        parseTimeoutSec: cfg.snapwc.parseTimeoutSec,
      });
      videoFile = r.filePath;
      if (r.mediaUrl) mediaUrl = r.mediaUrl;
      info('pipeline', `snapwc download OK -> ${videoFile}`);
    } catch (e) {
      warn('pipeline', `snapwc failed: ${(e as Error).message}`);
      if (cfg.snapwc.useFallback) {
        info('pipeline', 'falling back to yt-dlp...');
        try {
          videoFile = await downloadWithYtDlp(input.url, cfg.paths.downloadDir);
        } catch (e2) {
          throw new Error(`download failed via both snapwc and yt-dlp: ${(e as Error).message} | ${(e2 as Error).message}`);
        }
      } else {
        throw e;
      }
    }
  }

  if (!videoFile) {
    // --skip-download without --file: pick the newest media file in Downloads
    const newest = findNewestMedia(cfg.paths.downloadDir);
    if (!newest) throw new Error('no media file found (use --file to specify one)');
    videoFile = newest;
    info('pipeline', `using existing file: ${videoFile}`);
  }

  // ---------- 2. robust detection of the completed download ----------
  if (!input.explicitFile) {
    const confirmed = await waitForDownload({ dir: cfg.paths.downloadDir, startedAt: downloadStart });
    if (path.resolve(confirmed) !== path.resolve(videoFile)) {
      info('pipeline', `watcher picked ${confirmed}; using it`);
      videoFile = confirmed;
    }
  } else if (!fs.existsSync(input.explicitFile)) {
    throw new Error(`--file not found: ${input.explicitFile}`);
  }

  // ---------- 3. public URL for RecCloud ----------
  // Preferred: the media URL captured from the snapwc browser session (e.g.
  // bilibili CDN) — no re-upload needed. Fallback: local server + tunnel, then uguu.
  let upload: { url: string; method: 'uguu' | 'tunnel'; cleanup: () => Promise<void> } | null = null;
  let transcript: RecCloudResult | null = null;
  let lastErr: Error | null = null;

  if (mediaUrl) {
    info('pipeline', `using media URL from download session: ${mediaUrl.slice(0, 120)}`);
  }

  if (mediaUrl) {
    try {
      const client = new RecCloudClient({
        apiKey: cfg.reccloud.apiKey,
        baseUrl: cfg.reccloud.baseUrl,
        speakerRecognition: !input.noSpeaker && cfg.reccloud.speakerRecognition,
        language: input.language || cfg.pipeline.language || undefined,
        pollIntervalMs: cfg.pipeline.pollIntervalMs,
        maxPollMinutes: cfg.pipeline.maxPollMinutes,
      });
      const taskId = await client.createTask(mediaUrl);
      transcript = await client.poll(taskId);
    } catch (e) {
      lastErr = e as Error;
      warn('pipeline', `media-URL transcription failed: ${(e as Error).message}`);
    }
  }

  if (!transcript) {
    const uploadModes: ('auto' | 'uguu' | 'tunnel')[] = input.uploader ? [input.uploader] : ['tunnel', 'uguu'];
    for (const mode of uploadModes) {
      try {
        upload = await uploadFile(videoFile, mode);
        const client = new RecCloudClient({
          apiKey: cfg.reccloud.apiKey,
          baseUrl: cfg.reccloud.baseUrl,
          speakerRecognition: !input.noSpeaker && cfg.reccloud.speakerRecognition,
          language: input.language || cfg.pipeline.language || undefined,
          pollIntervalMs: cfg.pipeline.pollIntervalMs,
          maxPollMinutes: cfg.pipeline.maxPollMinutes,
        });
        const taskId = await client.createTask(upload.url);
        transcript = await client.poll(taskId);
        break; // success
      } catch (e) {
        lastErr = e as Error;
        warn('pipeline', `attempt via ${mode} failed: ${(e as Error).message}`);
        if (upload) await upload.cleanup().catch(() => {});
        upload = null;
      }
    }
  }

  if (!transcript) {
    throw new Error(`transcription failed on all methods: ${lastErr?.message ?? 'unknown'}`);
  }

  const titleBase = path.basename(videoFile, path.extname(videoFile));
  const slug = sanitizeName(`${titleBase}_${extractVideoId(input.url) ?? 'video'}`);
  const meta: TranscriptMeta = {
    sourceUrl: input.url,
    videoId: extractVideoId(input.url),
    title: titleBase,
    durationSec: transcript.duration,
    language: transcript.sourceLanguage || input.language || cfg.pipeline.language || 'auto',
    sourceLanguage: transcript.sourceLanguage,
    targetLanguage: transcript.targetLanguage,
    createdAt: new Date().toISOString(),
    reccloudTaskId: transcript.taskId,
  };

  // ---------- 4. storage (timestamped) ----------
  const stored = storeTranscript(cfg.paths.storageDir, slug, meta, transcript.segments, transcript.raw);

  // ---------- 5. RAG knowledge ----------
  const doc = buildKnowledge(transcript.segments, meta);
  const kf = storeKnowledge(cfg.paths.storageDir, slug, doc);

  const elapsedMin = ((Date.now() - t0) / 60000).toFixed(1);
  info('pipeline', `done in ${elapsedMin} min`);
  return {
    videoFile,
    uploadUrl: upload?.url ?? mediaUrl ?? '',
    uploadMethod: upload?.method ?? 'media-url',
    transcriptDir: stored.dir,
    knowledgeJson: kf.jsonPath,
    knowledgeMd: kf.mdPath,
    segments: transcript.segments.length,
    durationSec: transcript.duration,
  };
}

function findNewestMedia(dir: string): string | null {
  const { isMediaFile } = { isMediaFile: (n: string) => /\.(mp4|mkv|webm|flv|mov|avi|m4v|mp3|m4a|wav|aac)$/i.test(n) };
  try {
    const files = fs
      .readdirSync(dir)
      .filter((n) => isMediaFile(n))
      .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    return files.length ? path.join(dir, files[0].n) : null;
  } catch {
    return null;
  }
}
