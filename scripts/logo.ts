// Draws the bored-ci logo: a tunnel that tasks leave, fanning out to three workers. Writes assets/logo.svg, or with
// --check, fails when the committed file differs from what this script draws.
import { readFileSync, writeFileSync } from 'node:fs';

const colors = { tile: '#e6f7ec', border: '#b7e4c7', tunnel: '#1a7f37', task: '#ff7a00', worker: '#2da44e' };

const workers = [43, 93, 143]
  .map((x) => `  <rect x="${x}" y="166" width="34" height="26" rx="7" fill="${colors.worker}"/>`)
  .join('\n');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220" viewBox="0 0 220 220">
  <title>bored-ci</title>
  <rect x="1.5" y="1.5" width="217" height="217" rx="36" fill="${colors.tile}" stroke="${colors.border}" stroke-width="3"/>
  <path d="M45 95 A65 65 0 0 1 175 95 L148 95 A38 38 0 0 0 72 95 Z" fill="${colors.tunnel}"/>
  <path d="M110 100 L60 168 M110 100 L110 168 M110 100 L160 168" stroke="${colors.tunnel}" stroke-width="5" stroke-dasharray="2 9" stroke-linecap="round"/>
  <circle cx="110" cy="88" r="10" fill="${colors.task}"/>
${workers}
</svg>
`;

const path = new URL('../assets/logo.svg', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== svg) {
    console.error('assets/logo.svg is out of date; run npm run logo.');
    process.exit(1);
  }
} else {
  writeFileSync(path, svg);
}
