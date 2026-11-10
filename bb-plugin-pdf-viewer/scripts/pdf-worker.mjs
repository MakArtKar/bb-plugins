// Writes generated/pdf-worker.ts: pdf.js's worker source as a string.
// `bb plugin build` emits one app.js, so the worker cannot be a separate file;
// lib/pdfjs.ts starts it from a blob URL. Runs on `npm install` (postinstall).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const source = readFileSync(require.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs"), "utf8");

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "generated", "pdf-worker.ts");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `export const pdfWorkerSource = ${JSON.stringify(source)};\n`);
console.log(`wrote ${out} (${Math.round(source.length / 1024)} KB)`);
