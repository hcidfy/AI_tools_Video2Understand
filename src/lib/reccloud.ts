/**
 * RecCloud (录咖) speech-to-text API client.
 * Docs: https://reccloud.cn/speech-to-text-create-api-doc
 *       https://reccloud.cn/speech-to-text-query-api-doc
 *       https://reccloud.cn/speech-to-text-speaker-create-api-doc
 *       https://reccloud.cn/speech-to-text-speaker-query-api-doc
 */
import { info, warn, sleep } from './log.ts';

export interface RecCloudSegment {
  start: number; // ms
  end: number; // ms
  text: string;
  speaker?: string;
}

export interface RecCloudResult {
  taskId: string;
  duration: number; // seconds
  sourceLanguage: string;
  targetLanguage: string;
  segments: RecCloudSegment[];
  raw: unknown;
}

export interface RecCloudOptions {
  apiKey: string;
  baseUrl: string;
  speakerRecognition: boolean;
  language?: string;
  pollIntervalMs?: number;
  maxPollMinutes?: number;
}

interface TaskData {
  state: number;
  state_detail: string;
  progress: number;
  duration: number;
  source_language: string;
  target_language: string;
  result: unknown;
}

export class RecCloudClient {
  private opts: RecCloudOptions;

  constructor(opts: RecCloudOptions) {
    this.opts = opts;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const timeoutMs = 45000;
    const maxAttempts = 4;
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        return res;
      } catch (e) {
        lastErr = e as Error;
        if (attempt < maxAttempts) {
          info('reccloud', `request attempt ${attempt} failed (${(e as Error).message}), retrying...`);
          await sleep(3000 * attempt);
        }
      }
    }
    throw new Error(`reccloud request failed after ${maxAttempts} attempts: ${lastErr?.message}`);
  }

  async createTask(fileUrl: string): Promise<string> {
    // Speaker mode per doc: {"url", "type": 4, "speaker_recognition": 1} — no
    // content_type (its presence switches the backend to plain-text mode).
    const body: Record<string, unknown> = this.opts.speakerRecognition
      ? { url: fileUrl, type: 4, speaker_recognition: 1 }
      : { url: fileUrl, type: 4, content_type: 1 };
    if (this.opts.language) body.language = this.opts.language;

    const res = await this.request(`${this.opts.baseUrl}/api/tasks/audio/recognition`, {
      method: 'POST',
      headers: {
        TaskSource: 'ApiKey',
        'Content-Type': 'application/json',
        'x-api-key': this.opts.apiKey,
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { status: number; message?: string; data?: { task_id: string } };
    if (res.status !== 200 || json.status !== 200 || !json.data?.task_id) {
      throw new Error(`reccloud create failed (HTTP ${res.status}): ${JSON.stringify(json).slice(0, 400)}`);
    }
    info('reccloud', `task created: ${json.data.task_id}`);
    return json.data.task_id;
  }

  async queryTask(taskId: string): Promise<TaskData> {
    const res = await this.request(`${this.opts.baseUrl}/api/tasks/audio/recognition/${taskId}`, {
      headers: { 'X-API-KEY': this.opts.apiKey },
    });
    const json = (await res.json()) as { status: number; message?: string; data: TaskData };
    if (res.status !== 200) throw new Error(`reccloud query failed (HTTP ${res.status}): ${JSON.stringify(json).slice(0, 400)}`);
    return json.data;
  }

  /** Poll until complete (state 1) or failed (state < 0). */
  async poll(taskId: string): Promise<RecCloudResult> {
    const maxMs = (this.opts.maxPollMinutes ?? 60) * 60 * 1000;
    const interval = this.opts.pollIntervalMs ?? 8000;
    const start = Date.now();
    let lastProgress = -1;
    let lastBeat = 0;

    for (;;) {
      if (Date.now() - start > maxMs) {
        throw new Error(`reccloud poll timed out after ${this.opts.maxPollMinutes} min (task ${taskId})`);
      }
      const d = await this.queryTask(taskId);
      if (d.progress !== lastProgress) {
        info('reccloud', `task ${taskId.slice(0, 8)} state=${d.state} (${d.state_detail}) progress=${d.progress}%`);
        lastProgress = d.progress;
        lastBeat = Date.now();
      } else if (Date.now() - lastBeat > 60000) {
        info('reccloud', `task ${taskId.slice(0, 8)} still running (state=${d.state} progress=${d.progress}%)`);
        lastBeat = Date.now();
      }
      if (d.state === 1) {
        return {
          taskId,
          duration: d.duration ?? 0,
          sourceLanguage: d.source_language ?? '',
          targetLanguage: d.target_language ?? '',
          segments: normalizeResult(d.result),
          raw: d,
        };
      }
      if (d.state < 0) {
        throw new Error(`reccloud task failed: state=${d.state} detail=${d.state_detail}`);
      }
      await sleep(interval);
    }
  }
}

function normalizeResult(result: unknown): RecCloudSegment[] {
  if (Array.isArray(result)) {
    return result.map((r) => {
      const o = r as Record<string, unknown>;
      return {
        start: Number(o.start ?? 0),
        end: Number(o.end ?? 0),
        text: String(o.text ?? ''),
        speaker: o.speaker ? String(o.speaker) : undefined,
      };
    });
  }
  if (typeof result === 'string' && result.trim()) {
    // plain-text mode: no timestamps, one segment covering 0..duration (caller fixes end)
    return [{ start: 0, end: 0, text: result.trim() }];
  }
  return [];
}
