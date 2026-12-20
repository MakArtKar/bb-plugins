# Boards

Infinite boards for bb on [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT). Agents use `bb boards`; `skills/boards/SKILL.md` explains card types and sources.

- `contract.ts` — RPC contract, card, type and source schemas. `server.ts` — storage, CLI, live sources. `sources.ts` — runs SQL and commands.
- `ui/board.tsx` — the scene and its sync. `ui/card.tsx` — what each card draws. `ui/frame.ts` — the sandbox for card templates.
- `ui/prompts.tsx` — "Промпты" in bb's right panel: threads started from a board. They are hidden threads that carry the board in their plugin metadata; `server.ts` turns it into instructions and stops them when idle.
- `ui/excalidraw-theme.css` — Excalidraw's color variables set from bb's theme.
- `vendor/genui` — the renderer of [bb-plugin-genui](https://github.com/ComicBit/bb-plugin-genui) 0.3.2 (Apache-2.0), unchanged, because that plugin does not export it. Its data calls are forwarded to the installed genui plugin.
- `excalidraw.css` is Excalidraw's stylesheet without `@font-face` (bb's build has no font loader); the fonts are served from `assets/fonts`.

`tests/e2e.mjs` drives the page in Chrome against a separate throwaway bb (usage at the top of the file).

`npm test`, `npm run typecheck` (errors under `vendor/` come from the older SDK genui targets), `bb plugin build && bb plugin reload boards`.
