/** Shared logging helpers with phase markers. */
const ts = () => new Date().toISOString().slice(11, 23);

export function info(phase: string, msg: string): void {
  console.log(`[${ts()}] [${phase}] ${msg}`);
}
export function warn(phase: string, msg: string): void {
  console.warn(`[${ts()}] [${phase}] WARN: ${msg}`);
}
export function err(phase: string, msg: string): void {
  console.error(`[${ts()}] [${phase}] ERROR: ${msg}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
