// Copies Excalidraw's stylesheet into generated/ without its @font-face rules.
// Those rules point at .woff2 files that the plugin bundler cannot load; the
// UI then uses the system font. Canvas fonts are loaded by Excalidraw itself.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const source = "node_modules/@excalidraw/excalidraw/dist/prod/index.css";
const css = readFileSync(source, "utf8").replace(/@font-face\s*\{[^}]*\}/g, "");
mkdirSync("generated", { recursive: true });
writeFileSync("generated/excalidraw.css", css);
