// Bundle the hub's command line into one file that needs only Node, so
// `npx github:…` and a plain download run it (Node does not strip types
// from files under node_modules).
import { build } from "esbuild";

await build({
  entryPoints: ["hub/cli.ts"],
  outfile: process.argv[2] ?? "bin/multiplayer-hub.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "none",
  // ws loads its optional native helpers with require().
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  logLevel: "warning",
});
