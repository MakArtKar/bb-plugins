// The message.dispatch hook: bb asks it about every message before an agent
// gets it.
//
// In a copy of a teammate's thread the message waits for a turn in the
// author's thread. In the user's own thread it waits while a teammate's turn
// runs, and takes along what teammates wrote since the agent's last answer.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PromptInput } from "@get-bb/plugin-sdk/provider-bridge";
import type { EventsReader } from "../share/feed.ts";
import { MIRROR_PROVIDER_ID, PLUGIN_ID } from "../shared/wire.ts";
import { isNote, noteText } from "../turns/notes.ts";
import type { Relay } from "./relay.ts";

/** Ask again on our own, in case nothing else does. */
const ASK_AGAIN_MS = 30_000;
/** bb lets a queued message be changed only after the hook has answered about it. */
const AMEND_AFTER_MS = 50;
const RECHECK_AFTER_MS = 1_000;

type Row = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["queuedMessages"]["list"]>>[number];

export function registerGate(bb: BbPluginApi, relay: Relay): void {
  const events = bb.sdk.threads.events as unknown as EventsReader;
  const recheck = (): void => void bb.experimental_hooks.recheck("message.dispatch").catch(() => undefined);
  /** Messages whose note could not be added; they go without one. */
  const without = new Set<string>();
  const amending = new Set<string>();

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const { thread, queuedMessages: rows } = ctx;
    if (ctx.originPluginId === PLUGIN_ID) return { action: "proceed" };
    if (thread.providerId === MIRROR_PROVIDER_ID) {
      const mirror = relay.store.byThread(thread.id);
      if (mirror === null) return { action: "reject", message: "This copy of a teammate's thread is not followed any more." };
      const decision = relay.writer.decide(mirror, rows, ctx.input.blocks);
      return decision.action === "wait" ? { ...decision, recheckAt: Date.now() + ASK_AGAIN_MS } : decision;
    }
    const [row] = rows;
    const holder = relay.desk.authorMessage(thread.id, row?.createdAt ?? null);
    if (holder !== null) return { action: "wait", reason: `${relay.name(holder.memberId)} is writing`, recheckAt: Date.now() + ASK_AGAIN_MS };
    if (ctx.attempt === "start-turn" && relay.desk.hasForeignTurns(thread.id, thread.sourceThreadId) && !(row !== undefined && without.has(row.id))) {
      const hasNote = ctx.input.blocks.some(isNote);
      if (!hasNote && (await noteText(events, thread.id, (id) => relay.name(id))) !== null) {
        // The note goes into the queued message, so the message has to be queued first.
        if (row !== undefined) setTimeout(() => void amend(thread.id, row), AMEND_AFTER_MS);
        return { action: "wait", reason: "Adding what teammates wrote", recheckAt: Date.now() + 5_000 };
      }
    }
    if (row !== undefined) without.delete(row.id);
    relay.desk.authorSent(thread.id);
    return { action: "proceed" };
  });

  async function amend(threadId: string, asked: { id: string }): Promise<void> {
    if (amending.has(asked.id)) return;
    amending.add(asked.id);
    try {
      const rows = await bb.sdk.threads.queuedMessages.list({ threadId });
      const row = rows.find((candidate) => candidate.id === asked.id);
      if (row === undefined) return;
      const note = await noteText(events, threadId, (id) => relay.name(id));
      if (note !== null) {
        const input = [{ type: "text", text: note, mentions: [], visibility: "agent-only" }, ...row.content.filter((part) => !isNote(part))] as PromptInput[];
        await bb.sdk.threads.queuedMessages.update({ threadId, queuedMessageId: row.id, expectedUpdatedAt: row.updatedAt, input });
      }
    } catch (error) {
      without.add(asked.id);
      bb.log.warn(`could not add teammates' turns to a message: ${String(error)}`);
    } finally {
      amending.delete(asked.id);
      setTimeout(recheck, RECHECK_AFTER_MS);
    }
  }

  const ownRow = (entry: Row): boolean => entry.waitingOn?.kind === "plugin" && entry.waitingOn.pluginId === PLUGIN_ID;

  bb.events.on("message.queued", ({ entry }) => {
    const mirror = relay.store.byThread(entry.threadId);
    if (mirror !== null) {
      if (entry.originPluginId === PLUGIN_ID || mirror.state !== "active" || mirror.thread.visibility !== "public") return;
      relay.writer.queued(mirror, entry.id, entry.content as PromptInput[]);
      recheck();
      return;
    }
    if (ownRow(entry as Row) && relay.desk.runningTurn(entry.threadId) === null) recheck();
  });
  bb.events.on("message.dispatched", ({ entry }) => relay.writer.dispatched(entry.id));
  bb.events.on("message.cancelled", ({ entry }) => {
    relay.writer.cancelled(entry.id);
    if (relay.store.byThread(entry.threadId) === null) relay.desk.authorCancelled(entry.threadId);
  });
}
