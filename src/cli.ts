/** CLI entry: node src/cli.ts <video-url> [options] */
import readline from 'node:readline/promises';
import { runPipeline } from './pipeline.ts';
import { info } from './lib/log.ts';

interface CliArgs {
  url: string | null;
  skipDownload: boolean;
  explicitFile: string | null;
  uploader: 'auto' | 'uguu' | 'tunnel' | null;
  language: string | null;
  noSpeaker: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { url: null, skipDownload: false, explicitFile: null, uploader: null, language: null, noSpeaker: false };
  for (const arg of argv) {
    if (arg === '--skip-download') a.skipDownload = true;
    else if (arg === '--no-speaker') a.noSpeaker = true;
    else if (arg.startsWith('--file=')) a.explicitFile = arg.slice(7);
    else if (arg.startsWith('--uploader=')) a.uploader = arg.slice(11) as CliArgs['uploader'];
    else if (arg.startsWith('--lang=')) a.language = arg.slice(7);
    else if (arg.startsWith('--url=')) a.url = arg.slice(6);
    else if (arg.startsWith('-')) info('cli', `ignoring unknown option: ${arg}`);
    else a.url = arg;
  }
  return a;
}

async function promptUrl(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = await rl.question('请输入视频链接 (B站/YouTube): ');
    return ans.trim();
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let url = args.url;
  if (!url && !args.skipDownload) {
    url = await promptUrl();
  }
  if (!url && !args.explicitFile) {
    console.error('用法: node src/cli.ts <视频链接>  或  node src/cli.ts --skip-download --file=<路径>');
    process.exit(1);
  }

  const out = await runPipeline({
    url: url ?? (args.explicitFile ? args.explicitFile : ''),
    skipDownload: args.skipDownload,
    explicitFile: args.explicitFile,
    uploader: args.uploader ?? undefined,
    language: args.language ?? undefined,
    noSpeaker: args.noSpeaker,
  });

  console.log('\n===== 完成 =====');
  console.log(`视频文件 : ${out.videoFile}`);
  console.log(`转写目录 : ${out.transcriptDir}`);
  console.log(`知识JSON : ${out.knowledgeJson}`);
  console.log(`知识文档 : ${out.knowledgeMd}`);
  console.log(`片段数   : ${out.segments} | 视频时长: ${out.durationSec}s | 上传方式: ${out.uploadMethod}`);
}

main().catch((e) => {
  console.error(`\n流水线失败: ${(e as Error).message}`);
  process.exit(1);
});
