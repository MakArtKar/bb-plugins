# bb-plugin-chat-math

Renders inline LaTeX written as `$...$` in thread messages with KaTeX.

bb's chat markdown renders `$$...$$` math itself but leaves single-dollar math
as text. This plugin adds a frontend content script that finds `$...$` in user
and assistant messages and shows the rendered formula.

How it works:

- React owns the message DOM, so the plugin does not edit it. For each block
  (paragraph, list item, heading, table cell) with math it inserts a rendered
  copy after the block and hides the original. When the message changes, for
  example while it streams, the copy is rebuilt.
- Clicks on links and buttons in the copy are passed to the original, so file
  links and copy buttons keep working.
- The delimiter rules follow pandoc: no space after the opening `$` or before
  the closing `$`, and no digit right after the closing `$`. `$5 and $10`
  stays text. Text in code spans and code blocks stays literal.
- Invalid TeX stays as the original text.

Limits: math that markdown already changed cannot be recovered. Markdown
removes the backslash of `\{`, `\}`, `\,`, `\;`, `\|`, `\_` and similar
escapes, and `*a*` inside math can become emphasis. Write such formulas as
`$$...$$`, which bb parses as math before markdown.

## Build

```sh
npm install        # also writes generated/katex.css (KaTeX fonts inlined)
bb plugin build .
bb plugin install "$PWD" --yes
```
