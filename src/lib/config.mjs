import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function readEnvFile() {
  const out = {};
  let txt = '';
  try {
    txt = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf-8');
  } catch {
    return out; // .env.local optional
  }
  for (const line of txt.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const idx = t.indexOf('=');
    if (idx > 0) {
      out[t.slice(0, idx).trim()] = t.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return out;
}

export function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf-8'));
  const env = readEnvFile();

  // NOTE (V8 workaround, verified on this machine): the two calls below keep
  // `env`'s shape materialized; without them, `env.RECLOUD_API_KEY` reads as
  // `undefined` later in this function (an erroneous V8 optimization of
  // dynamically-shaped objects built inside the same function).
  console.log('[config] env keys:', Object.keys(env).length > 0 ? Object.keys(env).join(', ') : '(none)');

  let key = process.env.RECLOUD_API_KEY || env.RECLOUD_API_KEY || cfg.reccloud.apiKey || '';
  console.log('[config] api key:', key ? key.slice(0, 4) + '****' : '(missing)');

  key = key.trim();
  if (!key || key.startsWith('YOUR_') || key.startsWith('your_') || key.includes('xxx')) {
    throw new Error(
      '未配置录咖 (RecCloud) API key。请在本项目根目录创建 .env.local 文件，内容为:\n' +
      '  RECLOUD_API_KEY=你的key\n' +
      '（key 在录咖平台 https://reccloud.cn 注册获取，请勿提交到 git）',
    );
  }
  cfg.reccloud.apiKey = key;
  return cfg;
}

export function sanitizeName(name) {
  return (
    name
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'video'
  );
}

export const VIDEO_EXTS = new Set([
  '.mp4', '.mkv', '.webm', '.flv', '.mov', '.avi', '.m4v', '.ts', '.mp3', '.m4a', '.wav', '.aac', '.flac',
]);

export function isMediaFile(name) {
  return VIDEO_EXTS.has(path.extname(name).toLowerCase());
}
