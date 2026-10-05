import { describe, expect, it } from "vitest";
import { basePalette, cssColor, parseAnsi, stripAnsi } from "./ansi";
import {
  applyCarriageReturns,
  codeCellFileName,
  NotebookParseError,
  parseNotebook,
} from "./notebook";
import { normalizeMath } from "./math";
import { htmlToText, readWidgetModels, resolveWidget, widgetModelId } from "./widgets";
import { chooseDisplay, latexToMarkdown, splitAttachments } from "./outputs";

const v4 = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {
    kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" },
    language_info: { name: "python", file_extension: ".py" },
  },
  cells: [
    { cell_type: "markdown", id: "a", metadata: {}, source: ["# Title\n", "text"] },
    {
      cell_type: "code",
      id: "b",
      execution_count: 3,
      metadata: {},
      source: "print(1)",
      outputs: [
        { output_type: "stream", name: "stdout", text: ["1\n"] },
        { output_type: "stream", name: "stdout", text: "2\n" },
        { output_type: "stream", name: "stderr", text: "warn\n" },
        {
          output_type: "execute_result",
          execution_count: 3,
          data: { "text/plain": ["1"] },
          metadata: {},
        },
        { output_type: "error", ename: "ValueError", evalue: "bad", traceback: ["line1", "line2"] },
        { output_type: "mystery" },
      ],
    },
    { cell_type: "raw", metadata: {}, source: "raw" },
    { cell_type: "unknown", source: "x" },
  ],
};

describe("parseNotebook", () => {
  it("normalizes nbformat 4 cells and outputs", () => {
    const notebook = parseNotebook(JSON.stringify(v4));
    expect(notebook.kernelName).toBe("Python 3 (ipykernel)");
    expect(notebook.fileExtension).toBe(".py");
    expect(notebook.cells.map((cell) => cell.kind)).toEqual(["markdown", "code", "raw"]);
    expect(notebook.cells[0]).toMatchObject({ source: "# Title\ntext" });
    const code = notebook.cells[1];
    if (code.kind !== "code") throw new Error("expected code cell");
    expect(code.executionCount).toBe(3);
    expect(code.outputs).toEqual([
      { kind: "stream", name: "stdout", text: "1\n2\n" },
      { kind: "stream", name: "stderr", text: "warn\n" },
      { kind: "display", executionCount: 3, data: { "text/plain": "1" }, metadata: {} },
      { kind: "error", ename: "ValueError", evalue: "bad", traceback: "line1\nline2" },
    ]);
    expect(notebook.cells[2].id).toBe("cell-2");
  });

  it("upgrades nbformat 3 worksheets", () => {
    const notebook = parseNotebook(
      JSON.stringify({
        nbformat: 3,
        metadata: { language: "python" },
        worksheets: [
          {
            cells: [
              { cell_type: "heading", level: 2, source: "Intro" },
              {
                cell_type: "code",
                input: ["x = 1\n", "x"],
                prompt_number: 7,
                outputs: [
                  { output_type: "pyout", prompt_number: 7, text: ["1"], png: "AAAA" },
                  { output_type: "stream", stream: "stderr", text: "oops" },
                  { output_type: "pyerr", ename: "E", evalue: "v", traceback: [] },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(notebook.cells[0]).toMatchObject({ kind: "markdown", source: "## Intro" });
    const code = notebook.cells[1];
    if (code.kind !== "code") throw new Error("expected code cell");
    expect(code.source).toBe("x = 1\nx");
    expect(code.executionCount).toBe(7);
    expect(code.outputs[0]).toMatchObject({
      kind: "display",
      executionCount: 7,
      data: { "text/plain": "1", "image/png": "AAAA" },
    });
    expect(code.outputs[1]).toEqual({ kind: "stream", name: "stderr", text: "oops" });
    expect(code.outputs[2]).toMatchObject({ kind: "error", traceback: "E: v" });
  });

  it("rejects files that are not notebooks", () => {
    expect(() => parseNotebook("{")).toThrow(NotebookParseError);
    expect(() => parseNotebook("[]")).toThrow(NotebookParseError);
    expect(() => parseNotebook("{}")).toThrow(NotebookParseError);
  });

  it("falls back to the kernel language when language_info is missing", () => {
    const notebook = parseNotebook(
      JSON.stringify({ nbformat: 4, metadata: { kernelspec: { language: "R" } }, cells: [] }),
    );
    expect(notebook.language).toBe("r");
    expect(notebook.fileExtension).toBe(".r");
  });
});

describe("applyCarriageReturns", () => {
  it("keeps the final frame of a progress bar", () => {
    expect(applyCarriageReturns("10%\r50%\r100%\ndone\n")).toBe("100%\ndone\n");
    expect(applyCarriageReturns("abcdef\rXY")).toBe("XYcdef");
    expect(applyCarriageReturns("a\r\nb")).toBe("a\nb");
  });
});

describe("codeCellFileName", () => {
  it("follows cell magics", () => {
    expect(codeCellFileName("x = 1", ".py")).toBe("cell.py");
    expect(codeCellFileName("%%bash\nls", ".py")).toBe("cell.sh");
    expect(codeCellFileName("%%writefile -a conf/app.yaml\nk: v", ".py")).toBe("cell.yaml");
    expect(codeCellFileName("%%time\nx = 1", ".py")).toBe("cell.py");
  });
});

describe("chooseDisplay", () => {
  it("follows JupyterLab's order: HTML, Markdown, LaTeX, images, text", () => {
    expect(chooseDisplay({ "image/png": "AA\nBB", "text/plain": "<Figure>" })).toEqual({
      kind: "image",
      mime: "image/png",
      src: "data:image/png;base64,AABB",
    });
    expect(chooseDisplay({ "text/html": "<table></table>", "text/plain": "df" })).toEqual({
      kind: "html",
      html: "<table></table>",
      hasScripts: false,
    });
    expect(chooseDisplay({ "text/html": "<div></div><script>x()</script>" })).toMatchObject({
      hasScripts: true,
    });
    expect(chooseDisplay({ "text/latex": "$x^2$", "image/png": "AA" })).toEqual({
      kind: "markdown",
      markdown: "$$\nx^2\n$$",
    });
    // Script-only HTML falls back to a static image of the same output.
    expect(
      chooseDisplay({ "text/html": "<div id=p></div><script>Plotly()</script>", "image/png": "AA" }),
    ).toMatchObject({ kind: "image" });
    expect(chooseDisplay({ "application/json": { a: 1 } })).toEqual({
      kind: "json",
      text: '{\n  "a": 1\n}',
    });
    expect(chooseDisplay({ "application/x-thing": "?" })).toEqual({
      kind: "unsupported",
      mimes: ["application/x-thing"],
    });
  });

  it("wraps bare LaTeX in display math", () => {
    expect(latexToMarkdown("\\begin{align}a\\end{align}")).toBe("$$\n\\begin{align*}a\\end{align*}\n$$");
  });

  it("splits pasted attachment images out of markdown", () => {
    const attachments = { "my plot.png": { "image/png": "QQ==" } };
    expect(
      splitAttachments("Intro\n![x](attachment:my%20plot.png)\nOutro", attachments),
    ).toEqual([
      { kind: "markdown", text: "Intro" },
      { kind: "image", src: "data:image/png;base64,QQ==", alt: "x" },
      { kind: "markdown", text: "Outro" },
    ]);
    expect(splitAttachments('<img src="attachment:my plot.png" width="40">', attachments)).toEqual([
      { kind: "image", src: "data:image/png;base64,QQ==", alt: "my plot.png" },
    ]);
    expect(splitAttachments("See ![a](attachment:my%20plot.png) here", attachments)).toEqual([
      { kind: "markdown", text: "See " },
      { kind: "image", src: "data:image/png;base64,QQ==", alt: "a" },
      { kind: "markdown", text: " here" },
    ]);
    // Inside a code fence, or with no matching attachment, the line stays Markdown.
    const fenced = "```\n![x](attachment:my%20plot.png)\n```";
    expect(splitAttachments(fenced, attachments)).toEqual([{ kind: "markdown", text: fenced }]);
    expect(splitAttachments("![x](attachment:none.png)", attachments)).toEqual([
      { kind: "markdown", text: "![x](attachment:none.png)" },
    ]);
  });
});

describe("parseAnsi", () => {
  it("splits colored IPython traceback text", () => {
    const segments = parseAnsi("\x1b[0;31mValueError\x1b[0m: bad\x1b[1;32m!\x1b[39m?");
    expect(segments.map((segment) => segment.text)).toEqual(["ValueError", ": bad", "!", "?"]);
    expect(segments[0].style.fg).toEqual({ kind: "palette", index: 1 });
    expect(segments[1].style.fg).toBeNull();
    expect(segments[2].style).toMatchObject({ bold: true, fg: { kind: "palette", index: 2 } });
    expect(segments[3].style).toMatchObject({ bold: true, fg: null });
  });

  it("reads 256-color and truecolor codes and drops other escapes", () => {
    const [a, b] = parseAnsi("\x1b[38;5;196ma\x1b[48;2;1;2;3mb\x1b[2K\x1b]0;title\x07");
    expect(a.style.fg).toEqual({ kind: "palette", index: 196 });
    expect(b.style.bg).toEqual({ kind: "rgb", r: 1, g: 2, b: 3 });
    expect(stripAnsi("\x1b[31mred\x1b[0m\x1b]0;t\x07")).toBe("red");
  });

  it("maps palette indexes to CSS colors", () => {
    const palette = basePalette({ "terminal.ansiRed": "#ff0000" });
    expect(cssColor({ kind: "palette", index: 1 }, palette)).toBe("#ff0000");
    expect(cssColor({ kind: "palette", index: 196 }, palette)).toBe("rgb(255 0 0)");
    expect(cssColor({ kind: "palette", index: 232 }, palette)).toBe("rgb(8 8 8)");
  });
});

describe("normalizeMath", () => {
  it("rewrites inline Jupyter math to BB's $$ syntax", () => {
    expect(normalizeMath("Euler: $e^{i\\pi} + 1 = 0$ done")).toBe("Euler: $$e^{i\\pi} + 1 = 0$$ done");
    expect(normalizeMath("paren \\(a_1\\) and bracket \\[b\\] here")).toBe(
      "paren $$a_1$$ and bracket $$b$$ here",
    );
    expect(normalizeMath("keep $$x$$ as is")).toBe("keep $$x$$ as is");
  });

  it("leaves prices, escapes, and code alone", () => {
    expect(normalizeMath("costs $5 and $10 total")).toBe("costs $5 and $10 total");
    expect(normalizeMath("a \\$ sign and $ x$")).toBe("a \\$ sign and $ x$");
    expect(normalizeMath("run `echo $HOME$` or ``a $b$ c``, then $y$")).toBe(
      "run `echo $HOME$` or ``a $b$ c``, then $$y$$",
    );
    expect(normalizeMath("```bash\necho $x$\n```\n$z$")).toBe("```bash\necho $x$\n```\n$$z$$");
  });

  it("turns standalone and multi-line math into display blocks", () => {
    expect(normalizeMath("$$\\int x\\,dx$$")).toBe("$$\n\\int x\\,dx\n$$");
    expect(normalizeMath("\\[x = 1\\]")).toBe("$$\nx = 1\n$$");
    expect(normalizeMath("$$ a = b \\\\\nc = d $$\ntext $q$")).toBe(
      "$$\na = b \\\\\nc = d \n$$\ntext $$q$$",
    );
    expect(normalizeMath("\\[\nx\n\\]")).toBe("$$\nx\n$$");
    expect(normalizeMath("\\begin{align}\na &= b \\\\\n\\end{align}")).toBe(
      "$$\n\\begin{align*}\na &= b \\\\\n\\end{align*}\n$$",
    );
    expect(normalizeMath("$$\\begin{equation}x\\end{equation}$$")).toBe(
      "$$\n\\begin{equation*}x\\end{equation*}\n$$",
    );
  });

  it("closes a display block left open at the end of a cell", () => {
    expect(normalizeMath("$$\nx")).toBe("$$\nx\n$$");
  });
});

describe("widgets", () => {
  const tqdm = {
    bar: {
      model_name: "FloatProgressModel",
      state: { value: 235, max: 235, bar_style: "success" },
    },
    pre: { model_name: "HTMLModel", state: { value: "Epoch 1: 100%" } },
    post: { model_name: "HTMLModel", state: { value: " 235/235 [00:12&lt;00:00, 19.0it/s]" } },
    box: {
      model_name: "HBoxModel",
      state: { children: ["IPY_MODEL_pre", "IPY_MODEL_bar", "IPY_MODEL_post"] },
    },
  };

  it("reads Jupyter and Colab widget state layouts", () => {
    const key = "application/vnd.jupyter.widget-state+json";
    expect(Object.keys(readWidgetModels({ widgets: { [key]: { state: tqdm, version_major: 2 } } }))).toEqual(
      ["bar", "pre", "post", "box"],
    );
    expect(Object.keys(readWidgetModels({ widgets: { [key]: tqdm } }))).toEqual(["bar", "pre", "post", "box"]);
    expect(readWidgetModels({})).toEqual({});
  });

  it("resolves a tqdm progress bar to its final state", () => {
    expect(resolveWidget(tqdm, "box")).toEqual({
      kind: "progress",
      prefix: "Epoch 1: 100%",
      suffix: "235/235 [00:12<00:00, 19.0it/s]",
      fraction: 1,
      barStyle: "success",
    });
    expect(resolveWidget(tqdm, "missing")).toBeNull();
    expect(widgetModelId({ "application/vnd.jupyter.widget-view+json": { model_id: "box" } })).toBe("box");
  });

  it("decodes widget HTML to text", () => {
    expect(htmlToText("<b>a&amp;b</b>&#x3c;&#62;&nbsp;​")).toBe("a&b<> ");
  });
});
