// The message a run event sends to its owning thread: pure text building, so
// the wording is testable without a server.
//
//   [ml-watch] <run name> (<id>): <event with the key facts>.
//   <what to do next>
import type { EventKind, Run } from "./model";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** How the first line names each event. */
const LABEL: Record<EventKind, string> = {
  crashed: "crashed",
  finished: "finished",
  stalled: "stalled",
  slow: "slow",
  limit: "will hit the time limit",
};

/** `step 400/1000 (40%)`, `node c12`, `dresden-capella job 123`: what the monitor knows, in that order. */
export function runFacts(r: Run): string[] {
  const p = r.progress;
  const o = r.observed;
  const step =
    p && p.step !== null
      ? `step ${p.step}${p.totalSteps ? `/${p.totalSteps}${p.percent !== null ? ` (${Math.round(p.percent)}%)` : ""}` : ""}`
      : null;
  const node = o.wandb?.host ?? (o.slurm && o.slurm.nodes.length > 0 ? o.slurm.nodes.slice(0, 3).join(",") : null);
  const place = [r.host && r.host !== "local" ? r.host : null, r.jobId ? `job ${r.jobId}` : null].filter(Boolean).join(" ");
  return [step, node ? `node ${node}` : null, place || null].filter((fact): fact is string => fact !== null);
}

/** The first line: the event (`crashed — exit code 1: ...`) and the run facts. */
export function eventLine(r: Run, kind: EventKind, detail: string | null): string {
  const event = detail ? `${LABEL[kind]} — ${oneLine(detail).replace(/[.;\s]+$/, "")}` : LABEL[kind];
  const line = oneLine(`[ml-watch] ${r.name} (${r.id}): ${[event, ...runFacts(r)].join("; ")}`);
  return `${line.length > 500 ? `${line.slice(0, 499)}…` : line}.`;
}

/** What the owning agent is told to do: the run's own text for its end, else a default. */
export function followUp(r: Run, kind: EventKind): string {
  const show = `Read \`bb ml-watch show ${r.id}\``;
  if (kind === "finished") return r.onFinish ?? `${show} and continue your plan.`;
  if (kind === "crashed") return r.onCrash ?? `${show} and continue your plan.`;
  if (kind === "stalled") return `${show} and check that the run is still alive.`;
  if (kind === "slow") return `${show} and find the cause. A validation phase longer than the slow limit also looks like this; if that is the case, do nothing.`;
  return `${show} and make sure a checkpoint is saved before the time limit; plan the job that continues from it.`;
}

/** The whole thread message. */
export const eventMessage = (r: Run, kind: EventKind, detail: string | null) => `${eventLine(r, kind, detail)}\n${followUp(r, kind)}`;
