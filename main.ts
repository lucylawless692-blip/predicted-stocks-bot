// Steady Equity Desk — sandbox entrypoint for predicted-stocks-week-01.
//
// The live equities bot (node/bot.mjs) runs on the entrant's own machine
// against predicted.gg. This sandbox program only publishes the bind
// receipt: it copies PREDICTED.json from beside this script (the grader
// mounts the repository at /bot and runs from a read-only working
// directory elsewhere) into the output directory, byte for byte.

import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));

function findBindReceipt(): string {
  const candidates = [
    join(scriptDir, 'PREDICTED.json'),
    '/bot/PREDICTED.json',
    join(process.cwd(), 'PREDICTED.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`PREDICTED.json not found in any of: ${candidates.join(', ')}`);
}

function outputDirectory(): string {
  return process.env.MAKEFUN_OUTPUT_DIR || '/output';
}

function main(): void {
  // Nothing else written here is scored: the house reads the signed
  // window snapshot from predicted.gg and writes its own counts file.
  const source = findBindReceipt();
  const outDir = outputDirectory();
  mkdirSync(outDir, { recursive: true });
  const destination = join(outDir, 'PREDICTED.json');
  copyFileSync(source, destination);
  chmodSync(destination, 0o644);
  console.log(`PREDICTED.json copied from ${source} to ${destination}`);
}

main();
