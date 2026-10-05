# bb-plugin-ipynb

Opens Jupyter notebooks (`.ipynb`) in the BB right panel as rendered
notebooks instead of raw JSON.

## What it shows

- Markdown cells through BB's own Markdown renderer, including math
  (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`, `\begin{align}`), relative images, and
  pasted attachments.
- Code cells with BB's syntax highlighting. The language comes from the
  notebook's kernel; cell magics such as `%%bash` or `%%writefile x.yaml`
  switch the grammar for that cell.
- Saved outputs: stdout/stderr (with ANSI colors and `\r` progress bars),
  tracebacks, images (PNG, JPEG, GIF, WebP, SVG), HTML (pandas tables),
  Markdown, LaTeX, JSON, and tqdm progress bars from saved widget state.
- A **Raw** toggle that switches to BB's built-in preview of the JSON, and a
  reload button for notebooks that change on disk.

## Limits

- Read-only. Edit notebooks in Jupyter or as JSON.
- HTML outputs render in a sandboxed iframe without scripts, so interactive
  outputs (Plotly, Bokeh, Altair) show only their static parts or a static
  image when the notebook has one.
- Widgets render only when the notebook saved their state; otherwise the
  output's text fallback shows.

## Layout

- `app.tsx` registers the `fileOpener` for the `ipynb` extension.
- `components/notebook-viewer.tsx` loads the file through BB's file API and
  renders cells and outputs; `components/html-output.tsx` is the sandboxed
  HTML frame.
- `lib/` holds the pure logic, covered by `lib/notebook.test.ts`: notebook
  parsing (nbformat 4 and 3), output selection, math delimiter rewriting,
  ANSI parsing, and widget state.
- `server.ts` is empty: the viewer runs entirely in the app.

## Develop

```
npm install
npm test            # vitest
npm run typecheck
bb plugin build
bb plugin reload ipynb
```

To use BB's raw preview by default, pin it for the `ipynb` extension under
Settings → File openers.
