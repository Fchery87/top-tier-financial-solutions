// Runs real PDF extraction in its own Node process for pdf-routing.test.ts. pdf-parse loads a native addon
// (@napi-rs/canvas) that has crashed the Vitest runner when loaded inside its worker threads, so tests call this
// through a child process and read one JSON line back.
import { readFileSync } from 'node:fs';
import { parsePdfCreditReport } from '@/lib/parsers/pdf-parser';

async function main() {
  const file = process.argv[2];
  try {
    const data = await parsePdfCreditReport(readFileSync(file));
    process.stdout.write(JSON.stringify({ ok: true, rawText: data.rawText, source: data.detectedSource?.source }));
  } catch (error) {
    const err = error as { name?: string; code?: string };
    process.stdout.write(JSON.stringify({ ok: false, name: err.name, code: err.code }));
  }
}

void main();
