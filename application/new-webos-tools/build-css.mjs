// Compiles Tailwind ahead of time and lowers the output for the oldest supported TV engine.
// Run after changing any class name in ../new-webos-build: npm run build:css
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'lightningcss';

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(here, '../new-webos-build/vendor/tailwind.css');
const raw = path.join(os.tmpdir(), `vidlock-tailwind-${process.pid}.css`);

execFileSync(process.execPath, [path.join(here, 'node_modules/tailwindcss/lib/cli.js'),
  '-c', path.join(here, 'tailwind.config.cjs'), '-i', path.join(here, 'tailwind.css'), '-o', raw],
{ cwd: here, stdio: ['ignore', 'inherit', 'inherit'] });

const CHROMIUM_68 = 68 << 16; // webOS 5
const { code } = transform({ filename: 'tailwind.css', code: fs.readFileSync(raw), minify: true, targets: { chrome: CHROMIUM_68 } });
fs.writeFileSync(output, code);
fs.rmSync(raw);
console.log(`Wrote ${path.relative(process.cwd(), output)} (${code.length} bytes)`);
