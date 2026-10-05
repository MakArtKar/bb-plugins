// Reads ipywidgets state saved in notebook metadata so widget outputs can show
// their last value without a kernel. Only the shapes worth drawing statically
// are resolved: progress bars (tqdm's HBox of HTML + progress + HTML) and
// text widgets. Everything else falls back to the output's text/plain.
import type { JsonObject, MimeBundle } from "./notebook";

export type WidgetModels = Readonly<Record<string, JsonObject>>;

export type WidgetView =
  | {
      kind: "progress";
      prefix: string;
      suffix: string;
      /** 0..1 */
      fraction: number;
      barStyle: "success" | "danger" | "warning" | "info" | "";
    }
  | { kind: "text"; text: string };

const WIDGET_VIEW = "application/vnd.jupyter.widget-view+json";

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Widget models from `metadata.widgets`. Jupyter stores them under
 * `state`; Colab stores the id → model map directly.
 */
export function readWidgetModels(metadata: JsonObject): WidgetModels {
  const widgets = isObject(metadata.widgets) ? metadata.widgets : {};
  const saved = widgets["application/vnd.jupyter.widget-state+json"];
  if (!isObject(saved)) return {};
  const models = isObject(saved.state) ? saved.state : saved;
  const result: Record<string, JsonObject> = {};
  for (const [id, model] of Object.entries(models)) {
    if (isObject(model) && typeof model.model_name === "string") result[id] = model;
  }
  return result;
}

export function widgetModelId(bundle: MimeBundle): string | null {
  const view = bundle[WIDGET_VIEW];
  return isObject(view) && typeof view.model_id === "string" ? view.model_id : null;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Plain text of a widget's HTML value (tqdm escapes `<` in its ETA). */
export function htmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, code: string) => {
      if (code[0] === "#") {
        const point = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
        return Number.isFinite(point) && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
      }
      return ENTITIES[code.toLowerCase()] ?? entity;
    })
    .replace(/​/g, "");
}

function modelState(models: WidgetModels, reference: unknown): { name: string; state: JsonObject } | null {
  if (typeof reference !== "string") return null;
  const model = models[reference.replace(/^IPY_MODEL_/, "")];
  if (model === undefined) return null;
  return {
    name: String(model.model_name),
    state: isObject(model.state) ? model.state : {},
  };
}

function text(state: JsonObject): string {
  const value = typeof state.value === "string" ? state.value : "";
  const description = typeof state.description === "string" ? state.description : "";
  return htmlToText([description, value].filter(Boolean).join(" ")).trim();
}

function progress(state: JsonObject): Pick<Extract<WidgetView, { kind: "progress" }>, "fraction" | "barStyle"> {
  const value = typeof state.value === "number" ? state.value : 0;
  const min = typeof state.min === "number" ? state.min : 0;
  const max = typeof state.max === "number" ? state.max : 100;
  const fraction = max > min ? Math.min(Math.max((value - min) / (max - min), 0), 1) : 0;
  const style = state.bar_style;
  return {
    fraction,
    barStyle:
      style === "success" || style === "danger" || style === "warning" || style === "info" ? style : "",
  };
}

const PROGRESS_MODELS = new Set(["FloatProgressModel", "IntProgressModel"]);
const TEXT_MODELS = new Set(["HTMLModel", "LabelModel", "HTMLMathModel"]);

export function resolveWidget(models: WidgetModels, modelId: string): WidgetView | null {
  const root = modelState(models, modelId);
  if (root === null) return null;
  if (PROGRESS_MODELS.has(root.name)) {
    return { kind: "progress", prefix: text({ description: root.state.description }), suffix: "", ...progress(root.state) };
  }
  if (TEXT_MODELS.has(root.name)) return { kind: "text", text: text(root.state) };
  if (root.name !== "HBoxModel" || !Array.isArray(root.state.children)) return null;

  // tqdm.notebook: HBox(HTML prefix, FloatProgress, HTML suffix).
  const children = root.state.children.map((child) => modelState(models, child));
  const barIndex = children.findIndex((child) => child !== null && PROGRESS_MODELS.has(child.name));
  if (barIndex === -1) return null;
  const join = (part: typeof children) =>
    part
      .filter((child): child is NonNullable<typeof child> => child !== null && TEXT_MODELS.has(child.name))
      .map((child) => text(child.state))
      .filter(Boolean)
      .join(" ");
  const bar = children[barIndex];
  return {
    kind: "progress",
    prefix: join(children.slice(0, barIndex)),
    suffix: join(children.slice(barIndex + 1)),
    ...progress(bar === null ? {} : bar.state),
  };
}
