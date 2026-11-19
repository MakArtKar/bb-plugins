// Alerts: a node became degraded, a holder job ends soon while it still runs
// processes, a host stays unreachable (and comes back). One message per event
// with a cooldown, never a stream. Pure functions; server.ts stores the state
// and sends the messages.
import type { HostStatus } from "../server";
import { formatSpan, hostAvailability, type BoardNode } from "./board";

/**
 * One event (a node being degraded, a host being down, ...). `active` while
 * its condition holds, `since` the start of that (0: before alerts started),
 * `alerted` once its message went out, `sentAt` the last message for this
 * key, kept for the cooldown.
 */
export type AlertEvent = { active: boolean; since: number; sentAt: number | null; alerted: boolean };
export type AlertState = {
  /** False until the first evaluation, which takes hosts that are already down as known. */
  ready: boolean;
  events: Record<string, AlertEvent>;
};
export const emptyAlertState = (): AlertState => ({ ready: false, events: {} });

export type AlertOutput = {
  state: AlertState;
  /** Telegram messages: at most one per kind of event. */
  telegram: string[];
  /** Messages to threads that hold a reservation on a node that became degraded. */
  threads: Array<{ threadId: string; text: string }>;
};

/**
 * This computer slept for `ms`: that time does not count toward "unreachable
 * for N minutes" of a host whose alert has not gone out yet.
 */
export function pauseDownClocks(state: AlertState, ms: number): AlertState {
  return {
    ...state,
    events: Object.fromEntries(
      Object.entries(state.events).map(([key, event]) => [
        key,
        key.startsWith("down:") && event.active && !event.alerted && event.since > 0 ? { ...event, since: event.since + ms } : event,
      ]),
    ),
  };
}

/** A short label for the monitor's error text. */
export function classifyDownReason(error: string | null): string {
  const text = error ?? "";
  if (/PerSourcePenalties|Not allowed at this time/i.test(text)) return "penalty";
  if (/Host key verification failed|HOST IDENTIFICATION HAS CHANGED|Host key for \S+ has changed/i.test(text)) return "host key";
  if (/maintenance|wartung/i.test(text)) return "maintenance";
  if (/^squeue:|slurmctld|Slurm controller/i.test(text)) return "hung controller";
  if (/hangs after the key is offered/i.test(text)) return "login hang";
  if (/does not accept this account's key|Permission denied \(publickey/i.test(text)) return "key refused";
  if (/Authenticated to \S+/.test(text)) return "closed after login";
  if (
    /Could not resolve hostname|Name or service not known|name resolution|Network is unreachable|No route to host|timed out|Connection refused/i.test(
      text,
    )
  ) {
    return "VPN/DNS";
  }
  return "other";
}

/** The error without the retry time, which changes from poll to poll. */
const steadyReason = (error: string | null) =>
  (error ?? "no error text").replace(/ — (?:next attempt after|paused until|retry after|skipped until) \d\d:\d\d$/, "");

const jobLabel = (node: BoardNode) =>
  node.holder ? `${node.holder.name} (#${node.holder.jobId}) on ${node.alias}` : node.alias;

export function evaluateAlerts(input: {
  hosts: HostStatus[];
  nodes: BoardNode[];
  state: AlertState;
  now: number;
  /** A host must stay down this long before its alert. */
  downAlertMs: number;
  /** Least time between two alerts for the same node, job or host. */
  cooldownMs: number;
}): AlertOutput {
  const { hosts, nodes, state, now, downAlertMs, cooldownMs } = input;
  const events: Record<string, AlertEvent> = Object.fromEntries(
    Object.entries(state.events).map(([key, event]) => [key, { ...event }]),
  );
  const visited = new Set<string>();
  /**
   * Record the condition of one key. Returns "fire" when its alert is due,
   * "cleared" when an alerted condition ended. `condition` null: not known
   * now, keep the state.
   */
  const step = (key: string, condition: boolean | null, delayMs: number): "fire" | "cleared" | null => {
    visited.add(key);
    const previous = events[key];
    if (condition === null) return null;
    if (!condition) {
      if (!previous?.active) return null;
      events[key] = { ...previous, active: false, alerted: false };
      return previous.alerted ? "cleared" : null;
    }
    const event: AlertEvent = previous?.active
      ? previous
      : { active: true, since: now, sentAt: previous?.sentAt ?? null, alerted: false };
    events[key] = event;
    if (event.alerted || now - event.since < delayMs) return null;
    if (event.sentAt !== null && now - event.sentAt < cooldownMs) return null;
    event.alerted = true;
    event.sentAt = now;
    return "fire";
  };

  const telegram: string[] = [];
  const threads: AlertOutput["threads"] = [];

  // 1. Nodes that became degraded. Stale data and unread nodes say nothing.
  const degraded: BoardNode[] = [];
  for (const node of nodes) {
    if (node.holder === null) continue;
    const condition = node.stale || node.health === "unknown" ? null : node.health === "degraded";
    if (step(`degraded:${node.alias}/${node.node}`, condition, 0) === "fire") degraded.push(node);
  }
  if (degraded.length > 0) {
    const blocks = degraded.map((node) =>
      [
        degraded.length === 1 ? null : node.node,
        `Holder ${jobLabel(node)}`,
        `Seen: ${node.healthReason ?? "degraded"}`,
        node.busy === "ours" || node.busy === "foreign" ? `Running: ${node.occupant}` : null,
        node.reservation?.threadId ? `Reserved by thread ${node.reservation.threadId}, which gets a message too` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    const head =
      degraded.length === 1 ? `⚠️ GPU node degraded: ${degraded[0]!.node}` : `⚠️ ${degraded.length} GPU nodes degraded`;
    telegram.push(`${head}\n\n${blocks.join("\n\n")}\n\nNothing was cancelled.`);
    for (const node of degraded) {
      if (!node.reservation?.threadId) continue;
      threads.push({
        threadId: node.reservation.threadId,
        text: `[gpu-monitor] ${node.node}, which this thread reserved, is degraded: ${node.healthReason ?? "see `bb gpu-monitor nodes`"}. Holder ${jobLabel(node)}. Nothing was cancelled: check your run, move it if you must, then run \`bb gpu-monitor release ${node.node}\`.`,
      });
    }
  }

  // 2. Holder jobs that end soon while GPU processes still run on their nodes.
  const byJob = new Map<string, BoardNode[]>();
  for (const node of nodes) {
    if (node.holder === null) continue;
    const key = `holder:${node.alias}/${node.holder.jobId}`;
    byJob.set(key, [...(byJob.get(key) ?? []), node]);
  }
  const ending: BoardNode[][] = [];
  for (const [key, jobNodes] of byJob) {
    const fresh = jobNodes.filter((node) => !node.stale);
    const running = fresh.filter((node) => node.busy === "ours" || node.busy === "foreign");
    const soon = fresh.some(
      (node) => node.holderEndsSoon && node.holderEndsAt !== null && Date.parse(node.holderEndsAt) > now,
    );
    if (step(key, fresh.length === 0 ? null : soon && running.length > 0, 0) === "fire") ending.push(running);
  }
  if (ending.length > 0) {
    const blocks = ending.map((running) => {
      const first = running[0]!;
      return [
        `${jobLabel(first)}: ${first.holder!.timeLeft} left`,
        ...running.map((node) => `Still running on ${node.node}: ${node.occupant}`),
      ].join("\n");
    });
    const head =
      ending.length === 1 ? "⏳ Holder job ends soon with running processes" : `⏳ ${ending.length} holder jobs end soon with running processes`;
    telegram.push(`${head}\n\n${blocks.join("\n\n")}`);
  }

  // 3. Hosts that stay unreachable, and hosts that came back after an alert.
  const down: HostStatus[] = [];
  const recovered: Array<{ host: HostStatus; since: number }> = [];
  for (const host of hosts) {
    const key = `down:${host.alias}`;
    const availability = hostAvailability(host);
    if (!state.ready && availability === "down") {
      // Already down when alerts start: known, only its recovery is news.
      visited.add(key);
      events[key] = { active: true, since: 0, sentAt: null, alerted: true };
      continue;
    }
    const since = events[key]?.since ?? now;
    const result = step(key, availability === "unknown" ? null : availability === "down", downAlertMs);
    if (result === "fire") down.push(host);
    if (result === "cleared") recovered.push({ host, since });
  }
  if (down.length > 0) {
    const groups = new Map<string, { label: string; reason: string; aliases: string[] }>();
    for (const host of down) {
      const reason = steadyReason(host.error).slice(0, 400);
      const group = groups.get(reason) ?? { label: classifyDownReason(host.error), reason, aliases: [] };
      group.aliases.push(host.alias);
      groups.set(reason, group);
    }
    const longest = Math.max(...down.map((host) => now - (events[`down:${host.alias}`]?.since ?? now)));
    const head =
      down.length === 1
        ? `🔴 GPU host unreachable for ${formatSpan(longest)}: ${down[0]!.alias}`
        : `🔴 ${down.length} GPU hosts unreachable for ${formatSpan(longest)}`;
    const lines = [...groups.values()].map((group) =>
      down.length === 1
        ? `Reason (${group.label}): ${group.reason}`
        : `${group.aliases.join(", ")} (${group.label}): ${group.reason}`,
    );
    const off = down.some((host) => host.backgroundOff)
      ? "\n\nBackground polling is off for at least one of them until you press Refresh on the GPUs page."
      : "";
    telegram.push(`${head}\n\n${lines.join("\n")}${off}`);
  }
  if (recovered.length > 0) {
    const list = recovered
      .map(({ host, since }) => (since > 0 ? `${host.alias} (after ${formatSpan(now - since)})` : host.alias))
      .join(", ");
    telegram.push(`✅ GPU host${recovered.length === 1 ? "" : "s"} reachable again: ${list}`);
  }

  // Forget events whose subject is gone or fine, once the cooldown no longer needs them.
  for (const [key, event] of Object.entries(events)) {
    if (!visited.has(key)) event.active = false;
    if (!event.active && (event.sentAt === null || now - event.sentAt >= cooldownMs)) delete events[key];
  }
  return { state: { ready: true, events }, telegram, threads };
}
