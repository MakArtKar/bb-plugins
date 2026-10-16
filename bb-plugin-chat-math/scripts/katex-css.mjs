// Writes generated/katex.css: KaTeX's stylesheet with its woff2 fonts inlined.
// `bb plugin build` has no loader for font files, so the url(fonts/...)
// references in katex.min.css cannot be bundled as they are. Runs on
// `npm install` (postinstall).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dist = dirname(require.resolve("katex/dist/katex.min.css"));
const css = readFileSync(join(dist, "katex.min.css"), "utf8").replace(
  /src:url\((fonts\/[^)]+\.woff2)\) format\("woff2"\)[^;}]*/g,
  (_, file) => {
    const font = readFileSync(join(dist, file)).toString("base64");
    return `src:url(data:font/woff2;base64,${font}) format("woff2")`;
  },
);
if (/url\(fonts\//.test(css)) throw new Error("katex.min.css has a font this script does not inline");

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "generated", "katex.css");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, css);
console.log(`wrote ${out} (${Math.round(css.length / 1024)} KB)`);
