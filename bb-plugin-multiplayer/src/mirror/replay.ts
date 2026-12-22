// Turns a colleague's persisted thread events back into provider-bridge
// deltas, one source turn at a time.
//
// bb stores what a bridge emitted as assembled events: `item/started`,
// `item/completed` with full item objects, text/output deltas, and turn
// boundaries. The mirror bridge feeds those events (in seq order, in as many
// chunks as it likes) into a TurnReplayer, which emits the delta sequence
// that makes the mirror's own bb assemble the same rows. It works both for a
// finished turn (all events at once) and for a turn still running at the
// source (events arrive while the mirror turn stays open).

import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { FOREIGN_EXTENSION_KIND, PLUGIN_ID, type SharedRecord } from "../shared/wire.ts";

type DeltaOf<K extends ThreadDelta["kind"]> = Extract<ThreadDelta, { kind: K }>;
type ItemOpenDelta = DeltaOf<"item.open">;
type ItemCloseDelta = DeltaOf<"item.close">;
type DeltaItemShape = ItemOpenDelta["item"];
type DeltaPresentation = NonNullable<ItemOpenDelta["presentation"]>;
type CloseStatus = ItemCloseDelta["status"];
type TurnStatus = DeltaOf<"turn.boundary">["status"];

/** Longest string field copied into a mirror (outputs, results, diffs). */
export const MAX_FIELD_CHARS = 200_000;
const MAX_EXTENSION_PAYLOAD_CHARS = 60_000;
const FALLBACK_GLYPH = "Puzzle";
const TRUNCATION_NOTE = "\n…[cut]";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function cap(text: string, max = MAX_FIELD_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}${TRUNCATION_NOTE}`;
}

function capOpt(text: unknown): string | undefined {
  const value = str(text);
  return value === undefined ? undefined : cap(value);
}

/** Cap a JSON-ish value by its serialized size (results, arguments). */
function capUnknown(value: unknown, max = MAX_FIELD_CHARS): unknown {
  if (value === undefined) return undefined;
  if (typeof value === "string") return cap(value, max);
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (text === undefined || text.length <= max) return value;
  return cap(text, max);
}

function closeStatus(value: unknown): CloseStatus {
  return value === "failed" || value === "interrupted" || value === "pending"
    ? value
    : "completed";
}

function turnStatus(value: unknown): TurnStatus {
  return value === "failed" || value === "interrupted" ? value : "completed";
}

/**
 * Keep a source presentation, minus anything the mirror's bb would refuse:
 * a namespaced glyph (`<plugin>/<icon>`) only resolves for the plugin that
 * declared it, and the mirror provider declares none.
 */
export function sanitizePresentation(value: unknown): DeltaPresentation | undefined {
  if (!isRecord(value)) return undefined;
  const label = isRecord(value.label) ? value.label : undefined;
  const icon = isRecord(value.icon) ? value.icon : undefined;
  const pending = str(label?.pending);
  const completed = str(label?.completed);
  const glyph = str(icon?.glyph);
  if (pending === undefined || completed === undefined || glyph === undefined) {
    return undefined;
  }
  const foreign = glyph.includes("/") && !glyph.startsWith(`${PLUGIN_ID}/`);
  const out: Json = {
    label: { pending: pending.slice(0, 80), completed: completed.slice(0, 80) },
    icon: { glyph: foreign ? FALLBACK_GLYPH : glyph },
  };
  const title = str(value.title);
  if (title !== undefined) out.title = title;
  const detail = str(value.detail);
  if (detail !== undefined) out.detail = detail.slice(0, 280);
  if (typeof value.suppress === "boolean") out.suppress = value.suppress;
  if (isRecord(value.tint) && str(value.tint.light) !== undefined && str(value.tint.dark) !== undefined) {
    out.tint = { light: value.tint.light, dark: value.tint.dark };
  }
  if (isRecord(value.badge)) {
    const badge = value.badge;
    const badgeGlyph = str(badge.glyph);
    if (
      badgeGlyph !== undefined &&
      !badgeGlyph.includes("/") &&
      str(badge.hint) !== undefined &&
      str(badge.label) !== undefined &&
      (badge.tone === "neutral" || badge.tone === "destructive")
    ) {
      out.badge = { glyph: badgeGlyph, hint: badge.hint, label: badge.label, tone: badge.tone };
    }
  }
  return out as DeltaPresentation;
}

const DEFAULT_EXTENSION_PRESENTATION: DeltaPresentation = {
  label: { pending: "Working", completed: "Done" },
  icon: { glyph: FALLBACK_GLYPH },
};

/**
 * The delta shape for a persisted item. `phase` "open" leaves out the
 * fields a still-running item does not have yet (text, output).
 * Returns null for item types the mirror cannot show.
 */
export function shapeFromItem(item: Json, phase: "open" | "close"): DeltaItemShape | null {
  const open = phase === "open";
  switch (item.type) {
    case "commandExecution": {
      const shape: Json = {
        type: "command",
        command: cap(str(item.command) ?? ""),
        cwd: str(item.cwd) ?? "",
      };
      const description = str(item.description);
      if (description !== undefined) shape.description = description;
      if (!open) {
        const output = capOpt(item.aggregatedOutput);
        if (output !== undefined) shape.aggregatedOutput = output;
        const exitCode = num(item.exitCode);
        if (exitCode !== undefined) shape.exitCode = exitCode;
        const durationMs = num(item.durationMs);
        if (durationMs !== undefined) shape.durationMs = durationMs;
      }
      return shape as DeltaItemShape;
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return {
        type: "fileChange",
        changes: changes.filter(isRecord).map((change) => {
          const kind = change.kind === "add" || change.kind === "delete" ? change.kind : "update";
          const out: Json = { path: str(change.path) ?? "", kind };
          const movePath = str(change.movePath);
          if (movePath !== undefined) out.movePath = movePath;
          const diff = capOpt(change.diff);
          if (diff !== undefined) out.diff = diff;
          return out;
        }),
      } as DeltaItemShape;
    }
    case "toolCall": {
      const shape: Json = { type: "tool", tool: str(item.tool) ?? "tool" };
      const server = str(item.server);
      if (server !== undefined) shape.server = server;
      if (item.arguments !== undefined) shape.args = capUnknown(item.arguments, 50_000);
      if (!open) {
        if (item.result !== undefined) shape.result = capUnknown(item.result);
        const error = capOpt(item.error);
        if (error !== undefined) shape.error = error;
        const durationMs = num(item.durationMs);
        if (durationMs !== undefined) shape.durationMs = durationMs;
      }
      return shape as DeltaItemShape;
    }
    case "contextCompaction":
      return { type: "compaction" } as DeltaItemShape;
    case "agentMessage":
      return { type: "agentMessage", text: open ? "" : cap(str(item.text) ?? "") } as DeltaItemShape;
    case "plan":
      return { type: "plan", text: open ? "" : cap(str(item.text) ?? "") } as DeltaItemShape;
    case "reasoning": {
      const strings = (value: unknown) =>
        Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string").map((entry) => cap(entry)) : [];
      return {
        type: "reasoning",
        summary: open ? [] : strings(item.summary),
        content: open ? [] : strings(item.content),
      } as DeltaItemShape;
    }
    case "webSearch": {
      const queries = Array.isArray(item.queries)
        ? item.queries.filter((query): query is string => typeof query === "string" && query !== "")
        : [];
      return { type: "webSearch", queries: queries.length > 0 ? queries : ["web search"] } as DeltaItemShape;
    }
    case "webFetch":
      return {
        type: "webFetch",
        url: str(item.url) ?? "",
        prompt: str(item.prompt) ?? null,
        pattern: str(item.pattern) ?? null,
      } as DeltaItemShape;
    case "imageView":
      return { type: "imageView", path: str(item.path) ?? "" } as DeltaItemShape;
    case "imageGeneration": {
      const shape: Json = {
        type: "imageGeneration",
        prompt: str(item.prompt) ?? null,
        path: str(item.path) ?? null,
        error: str(item.error) ?? null,
        transparentBackground: item.transparentBackground === true,
      };
      const result = capOpt(item.result);
      if (!open && result !== undefined) shape.result = result;
      return shape as DeltaItemShape;
    }
    case "backgroundTask": {
      const shape: Json = {
        type: "backgroundTask",
        familyId: str(item.familyId) ?? str(item.id) ?? "task",
        taskType: str(item.taskType) ?? "task",
        description: str(item.description) ?? "",
        status: closeStatus(item.status),
        taskStatus: str(item.taskStatus) ?? "completed",
        skipTranscript: item.skipTranscript === true,
      };
      if (typeof item.foreground === "boolean") shape.foreground = item.foreground;
      for (const key of ["workflowName", "summary", "error", "outputFile"] as const) {
        const value = capOpt(item[key]);
        if (value !== undefined) shape[key] = value;
      }
      if (isRecord(item.workflow)) shape.workflow = item.workflow;
      if (isRecord(item.usage)) shape.usage = item.usage;
      if (open) shape.status = "pending";
      return shape as DeltaItemShape;
    }
    case "fileRead": {
      const shape: Json = { type: "fileRead", path: str(item.path) ?? "" };
      const cmd = str(item.cmd);
      if (cmd !== undefined) shape.cmd = cmd;
      return shape as DeltaItemShape;
    }
    case "search": {
      const mode = item.mode === "path" || item.mode === "list" ? item.mode : "content";
      const shape: Json = { type: "search", mode, query: str(item.query) ?? "" };
      const path = str(item.path);
      if (path !== undefined) shape.path = path;
      const cmd = str(item.cmd);
      if (cmd !== undefined) shape.cmd = cmd;
      return shape as DeltaItemShape;
    }
    case "delegation": {
      const shape: Json = {
        type: "delegation",
        childRef: str(item.childRef) ?? str(item.id) ?? "child",
        label: str(item.label) ?? "Delegated work",
        background: item.background === true,
      };
      const summary = capOpt(item.summary);
      if (!open && summary !== undefined) shape.summary = summary;
      return shape as DeltaItemShape;
    }
    case "planSteps": {
      const steps = Array.isArray(item.steps) ? item.steps.filter(isRecord) : [];
      const shape: Json = {
        type: "planSteps",
        steps: steps.map((step) => {
          const out: Json = { step: str(step.step) ?? "" };
          if (
            step.status === "pending" ||
            step.status === "active" ||
            step.status === "completed" ||
            step.status === "failed"
          ) {
            out.status = step.status;
          }
          return out;
        }),
      };
      const explanation = str(item.explanation);
      if (explanation !== undefined) shape.explanation = explanation;
      return shape as DeltaItemShape;
    }
    case "extension": {
      let payload: unknown = { sourceKind: str(item.kind) ?? "unknown", payload: item.payload ?? null };
      const size = JSON.stringify(payload)?.length ?? 0;
      if (size > MAX_EXTENSION_PAYLOAD_CHARS) {
        payload = { sourceKind: str(item.kind) ?? "unknown", payload: null, truncated: true };
      }
      return { type: "extension", kind: FOREIGN_EXTENSION_KIND, payload } as DeltaItemShape;
    }
    default:
      return null;
  }
}

/** Fields `item.close` carries beside the shape. */
function closeExtras(item: Json): Partial<ItemCloseDelta> {
  const extras: Partial<ItemCloseDelta> = {};
  if (item.type === "commandExecution") {
    const exitCode = num(item.exitCode);
    if (exitCode !== undefined) extras.exitCode = exitCode;
    const output = capOpt(item.aggregatedOutput);
    if (output !== undefined) extras.aggregatedOutput = output;
  }
  if (item.type === "webSearch" || item.type === "webFetch") {
    const resultText = capOpt(item.resultText);
    if (resultText !== undefined) extras.resultText = resultText;
  }
  if (item.type === "fileChange" && item.status === "failed") {
    const error = str(item.error);
    if (error !== undefined && error.trim() !== "") extras.resultText = cap(error, 20_000);
  }
  if (item.approvalStatus === "denied") extras.approvalStatus = "denied";
  return extras;
}

const THREAD_ATTACHED_DELTAS = new Set([
  "item/delegation/progress",
  "item/delegation/completed",
  "item/backgroundTask/progress",
  "item/backgroundTask/completed",
]);

const TEXT_DELTA_CHANNELS: Record<string, DeltaOf<"item.textDelta">["channel"]> = {
  "item/agentMessage/delta": "agentMessage",
  "item/reasoning/textDelta": "reasoningText",
  "item/reasoning/summaryTextDelta": "reasoningSummary",
  "item/plan/delta": "plan",
};

const OUTPUT_DELTA_CHANNELS: Record<string, DeltaOf<"item.outputDelta">["channel"]> = {
  "item/commandExecution/outputDelta": "command",
  "item/fileChange/outputDelta": "fileChange",
};

/** Source event types a mirror needs; everything else stays home. */
export const MIRRORED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "client/turn/requested",
  "turn/started",
  "turn/completed",
  "turn/input/accepted",
  "item/started",
  "item/completed",
  ...Object.keys(TEXT_DELTA_CHANNELS),
  ...Object.keys(OUTPUT_DELTA_CHANNELS),
  ...THREAD_ATTACHED_DELTAS,
  "thread/tokenUsage/updated",
  "thread/contextWindowUsage/updated",
  "turn/diff/updated",
]);

/** Text of a `client/turn/requested` input, attachments named in brackets. */
export function requestText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  const parts: string[] = [];
  for (const part of input) {
    if (!isRecord(part) || part.visibility === "agent-only") continue;
    switch (part.type) {
      case "text":
        if (typeof part.text === "string") parts.push(part.text);
        break;
      case "image":
        parts.push("[image]");
        break;
      case "localImage":
      case "localFile": {
        const name = str(part.name) ?? str(part.path)?.split(/[\\/]/u).pop() ?? "file";
        parts.push(`[${part.type === "localImage" ? "image" : "file"}: ${name}]`);
        break;
      }
      default:
        break;
    }
  }
  return parts.join("\n").trim();
}

interface OpenItem {
  turn: string | undefined; // providerTurnId for child turns
  parentRef: string | undefined;
  shape: DeltaItemShape;
}

/**
 * A background item (a background task or background delegation) still open
 * when its turn ended. bb attaches these to the thread, not the turn, so they
 * can settle later; the next replay of the same mirror closes them when the
 * source does.
 */
export interface CarriedItem {
  id: string;
  parentRef: string | undefined;
  shape: DeltaItemShape;
}

export interface TurnReplayerOptions {
  /** The source root turn this mirror turn replays. */
  rootTurnId: string;
  /** The request that started the source turn; already shown as the mirror's own message. */
  inputRequestId: string | null;
  /** Background items earlier replays left open. */
  carried?: readonly CarriedItem[];
}

function isThreadAttached(shape: DeltaItemShape): boolean {
  return shape.type === "backgroundTask" || (shape.type === "delegation" && shape.background === true);
}

/**
 * Stateful converter for one source root turn. Feed events in seq order with
 * push(); `done` turns true once the root turn's boundary has been emitted.
 */
export class TurnReplayer {
  private readonly rootTurnId: string;
  private readonly inputRequestId: string | null;
  private readonly childTurns = new Set<string>();
  private readonly familyItems = new Set<string>();
  private readonly openItems = new Map<string, OpenItem>();
  private readonly settledItems = new Set<string>();
  private readonly requests = new Map<string, string>();
  private readonly acceptedRequests = new Set<string>();
  private lastSeq = 0;
  private finished = false;

  constructor(options: TurnReplayerOptions) {
    this.rootTurnId = options.rootTurnId;
    this.inputRequestId = options.inputRequestId;
    if (options.inputRequestId !== null) this.acceptedRequests.add(options.inputRequestId);
    for (const item of options.carried ?? []) {
      this.familyItems.add(item.id);
      this.openItems.set(item.id, { turn: undefined, parentRef: item.parentRef, shape: item.shape });
    }
  }

  /** Background items still open; hand them to the next replay of this mirror. */
  carriedOut(): CarriedItem[] {
    const out: CarriedItem[] = [];
    for (const [id, open] of this.openItems) {
      if (isThreadAttached(open.shape)) out.push({ id, parentRef: open.parentRef, shape: open.shape });
    }
    return out;
  }

  get done(): boolean {
    return this.finished;
  }

  get cursor(): number {
    return this.lastSeq;
  }

  push(events: readonly SharedRecord[]): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    for (const event of events) {
      if (this.finished) break;
      if (event.seq <= this.lastSeq) continue;
      this.lastSeq = event.seq;
      this.apply(event, out);
    }
    return out;
  }

  /** End the mirror turn early (source gone, stop requested). */
  abort(status: TurnStatus = "interrupted", note?: string): ThreadDelta[] {
    if (this.finished) return [];
    const out: ThreadDelta[] = [];
    if (note !== undefined) {
      const key = { providerItemId: `mirror-note-${this.rootTurnId}-${this.lastSeq}` };
      out.push(
        { kind: "item.open", key, item: { type: "agentMessage", text: "" } },
        { kind: "item.close", key, status: "completed", item: { type: "agentMessage", text: note } },
      );
    }
    this.finish(status, undefined, out);
    return out;
  }

  private inFamily(turnId: string | null): boolean {
    return turnId !== null && (turnId === this.rootTurnId || this.childTurns.has(turnId));
  }

  private providerTurnFor(turnId: string | null): string | undefined {
    return turnId !== null && this.childTurns.has(turnId) ? turnId : undefined;
  }

  private apply(event: SharedRecord, out: ThreadDelta[]): void {
    const { data } = event;
    switch (event.type) {
      case "client/turn/requested": {
        const requestId = str(data.requestId);
        if (requestId !== undefined) this.requests.set(requestId, requestText(data.input));
        return;
      }
      case "turn/started": {
        const parent = str(data.parentToolCallId);
        if (event.turnId === null || event.turnId === this.rootTurnId) return;
        if (parent !== undefined && this.familyItems.has(parent) && !this.childTurns.has(event.turnId)) {
          this.childTurns.add(event.turnId);
          out.push({ kind: "turn.open", providerTurnId: event.turnId, parentRef: parent });
        }
        return;
      }
      case "turn/input/accepted": {
        if (event.turnId !== this.rootTurnId) return;
        const requestId = str(data.clientRequestId);
        if (requestId === undefined || this.acceptedRequests.has(requestId)) return;
        this.acceptedRequests.add(requestId);
        const text = this.requests.get(requestId);
        // A steer the colleague sent while their turn was running.
        if (text !== undefined && text !== "") out.push({ kind: "input.provider", text: cap(text, 50_000) });
        return;
      }
      case "turn/completed": {
        if (event.turnId === this.rootTurnId) {
          const error = isRecord(data.error) ? str(data.error.message) : undefined;
          this.finish(turnStatus(data.status), error, out);
          return;
        }
        if (event.turnId !== null && this.childTurns.has(event.turnId)) {
          this.closeItemsOfTurn(event.turnId, out);
          out.push({ kind: "turn.boundary", status: turnStatus(data.status), providerTurnId: event.turnId });
          this.childTurns.delete(event.turnId);
        }
        return;
      }
      case "item/started":
      case "item/completed": {
        if (!isRecord(data.item)) return;
        const item = data.item;
        const id = str(item.id);
        if (id === undefined) return;
        const threadScoped = event.turnId === null;
        if (threadScoped ? !this.familyItems.has(id) : !this.inFamily(event.turnId)) return;
        if (event.type === "item/started") this.openItem(item, id, event.turnId, out);
        else this.closeItem(item, id, event.turnId, out);
        return;
      }
      default:
        break;
    }

    if (THREAD_ATTACHED_DELTAS.has(event.type)) {
      if (!isRecord(data.item)) return;
      const id = str(data.item.id);
      if (id === undefined || !this.familyItems.has(id)) return;
      if (event.type.endsWith("/completed")) {
        this.closeItem(data.item, id, null, out);
      } else if (this.openItems.has(id)) {
        const snapshot = shapeFromItem(data.item, "close");
        if (snapshot !== null && (snapshot.type === "backgroundTask" || snapshot.type === "delegation")) {
          const open = this.openItems.get(id);
          out.push({
            kind: "item.progress",
            key: this.keyFor(id, open?.parentRef),
            snapshot,
          } as ThreadDelta);
        }
      }
      return;
    }

    const textChannel = TEXT_DELTA_CHANNELS[event.type];
    const outputChannel = OUTPUT_DELTA_CHANNELS[event.type];
    if (textChannel !== undefined || outputChannel !== undefined) {
      const itemId = str(data.itemId);
      const delta = str(data.delta);
      if (itemId === undefined || delta === undefined || delta === "") return;
      const open = this.openItems.get(itemId);
      if (open === undefined) return;
      const providerTurnId = open.turn;
      const key = this.keyFor(itemId, open.parentRef);
      out.push(
        textChannel !== undefined
          ? ({ kind: "item.textDelta", key, channel: textChannel, text: delta, ...(providerTurnId ? { providerTurnId } : {}) } as ThreadDelta)
          : ({ kind: "item.outputDelta", key, channel: outputChannel, text: delta, ...(providerTurnId ? { providerTurnId } : {}) } as ThreadDelta),
      );
      return;
    }

    if (!this.inFamily(event.turnId)) return;
    if (event.type === "thread/tokenUsage/updated" && isRecord(data.tokenUsage)) {
      const usage = data.tokenUsage;
      if (isRecord(usage.total) && isRecord(usage.last)) {
        out.push({
          kind: "usage",
          total: tokenBreakdown(usage.total),
          last: tokenBreakdown(usage.last),
          modelContextWindow: num(usage.modelContextWindow) ?? null,
        } as ThreadDelta);
      }
      return;
    }
    if (event.type === "thread/contextWindowUsage/updated" && isRecord(data.contextWindowUsage)) {
      const usage = data.contextWindowUsage;
      out.push({
        kind: "contextWindow",
        used: num(usage.usedTokens) ?? null,
        size: num(usage.modelContextWindow) ?? null,
        estimated: usage.estimated === true,
        attach: "currentOrLast",
      } as ThreadDelta);
      return;
    }
    if (event.type === "turn/diff/updated") {
      const diff = str(data.diff);
      if (diff !== undefined && diff.length <= MAX_FIELD_CHARS) out.push({ kind: "turn.diff", diff } as ThreadDelta);
    }
  }

  private keyFor(id: string, parentRef: string | undefined): ItemOpenDelta["key"] {
    return parentRef === undefined ? { providerItemId: id } : { providerItemId: id, parentRef };
  }

  private parentRefOf(item: Json): string | undefined {
    const parent = str(item.parentToolCallId);
    return parent !== undefined && this.familyItems.has(parent) ? parent : undefined;
  }

  private openItem(item: Json, id: string, turnId: string | null, out: ThreadDelta[]): void {
    if (this.openItems.has(id) || this.settledItems.has(id)) return;
    const shape = shapeFromItem(item, "open");
    this.familyItems.add(id);
    if (shape === null) return;
    const parentRef = this.parentRefOf(item);
    const providerTurnId = this.providerTurnFor(turnId);
    const presentation = this.presentationFor(item, shape);
    out.push({
      kind: "item.open",
      key: this.keyFor(id, parentRef),
      item: shape,
      ...(presentation === undefined ? {} : { presentation }),
      ...(providerTurnId === undefined ? {} : { providerTurnId }),
    } as ThreadDelta);
    this.openItems.set(id, { turn: providerTurnId, parentRef, shape });
  }

  private closeItem(item: Json, id: string, turnId: string | null, out: ThreadDelta[]): void {
    if (this.settledItems.has(id)) return;
    this.familyItems.add(id);
    const shape = shapeFromItem(item, "close");
    if (shape === null) {
      this.openItems.delete(id);
      return;
    }
    const open = this.openItems.get(id);
    const parentRef = open?.parentRef ?? this.parentRefOf(item);
    const providerTurnId = open?.turn ?? this.providerTurnFor(turnId);
    const presentation = this.presentationFor(item, shape);
    out.push({
      kind: "item.close",
      key: this.keyFor(id, parentRef),
      status: closeStatus(item.status),
      item: shape,
      ...closeExtras(item),
      ...(presentation === undefined ? {} : { presentation }),
      ...(providerTurnId === undefined ? {} : { providerTurnId }),
    } as ThreadDelta);
    this.openItems.delete(id);
    this.settledItems.add(id);
  }

  private presentationFor(item: Json, shape: DeltaItemShape): DeltaPresentation | undefined {
    const presentation = sanitizePresentation(item.presentation);
    if (shape.type === "extension") return presentation ?? DEFAULT_EXTENSION_PRESENTATION;
    return presentation;
  }

  /**
   * Close what the source left open when its turn ended, so the mirror never
   * shows live work forever. Background items stay open: they belong to the
   * thread and may still settle at the source (see CarriedItem).
   */
  private closeItemsOfTurn(childTurn: string | undefined, out: ThreadDelta[]): void {
    for (const [id, open] of [...this.openItems]) {
      if (childTurn !== undefined && open.turn !== childTurn) continue;
      if (isThreadAttached(open.shape)) continue;
      out.push({
        kind: "item.close",
        key: this.keyFor(id, open.parentRef),
        status: "interrupted",
        item: open.shape,
        ...(open.turn === undefined ? {} : { providerTurnId: open.turn }),
      } as ThreadDelta);
      this.openItems.delete(id);
      this.settledItems.add(id);
    }
  }

  private finish(status: TurnStatus, error: string | undefined, out: ThreadDelta[]): void {
    for (const child of [...this.childTurns]) {
      this.closeItemsOfTurn(child, out);
      out.push({ kind: "turn.boundary", status: "interrupted", providerTurnId: child });
      this.childTurns.delete(child);
    }
    this.closeItemsOfTurn(undefined, out);
    out.push({
      kind: "turn.boundary",
      status,
      ...(error === undefined || status === "completed" ? {} : { error: { message: cap(error, 4_000) } }),
    } as ThreadDelta);
    this.finished = true;
  }
}

function tokenBreakdown(value: Json): Json {
  const pick = (key: string) => num(value[key]) ?? 0;
  const out: Json = {
    inputTokens: pick("inputTokens"),
    cachedInputTokens: pick("cachedInputTokens"),
    outputTokens: pick("outputTokens"),
    reasoningOutputTokens: pick("reasoningOutputTokens"),
    totalTokens: pick("totalTokens"),
  };
  for (const key of ["cacheReadInputTokens", "cacheWriteInputTokens"]) {
    const extra = num(value[key]);
    if (extra !== undefined) out[key] = extra;
  }
  return out;
}
