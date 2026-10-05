Read Jupyter notebooks in the right panel the way Jupyter shows them.

## What you get

- Rendered Markdown with math, highlighted code cells, and saved outputs:
  plots, pandas tables, tracebacks, LaTeX, and tqdm progress bars.
- A **Raw** toggle for the notebook's JSON and a reload button.

## How it works

The viewer reads the file through BB's file API and renders it in the app.
Nothing runs: notebook HTML shows in a sandboxed frame without scripts, and
no kernel starts.
