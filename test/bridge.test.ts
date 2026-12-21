// The mirror agent against bb's own checks for provider bridges. Its everyday
// work is covered end to end in copies.test.ts and writing.test.ts.

import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  type PromptInput,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_formatConformanceReport,
  experimental_runBridgeConformance,
  type BridgeConformanceTransport,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it } from "vitest";
import { createMirrorBridge } from "../src/bridge/mirror-bridge.ts";
import { MIRROR_MODEL_ID, MIRROR_PROVIDER_ID, mirrorFetchParamsSchema, replayMarker, type MirrorFetchParams, type MirrorFetchResult, type SharedRecord } from "../src/shared/wire.ts";
import { syntheticClaudeRows } from "./fixtures/synthetic-claude.ts";
import { until } from "./helpers/fake-bb.ts";
import { rootTurns, toRecords, type RootTurn } from "./helpers/roundtrip.ts";

type Json = Record<string, unknown>;

const NOTHING: MirrorFetchResult = { status: "waiting", rootTurnId: null, inputRequestId: null, records: [], lastSeq: 0, hasMore: false, message: null };

function ok(turn: RootTurn, records: SharedRecord[]): MirrorFetchResult {
  return { ...NOTHING, status: "ok", rootTurnId: turn.turnId, inputRequestId: turn.inputRequestId, records, lastSeq: records.at(-1)?.seq ?? 0 };
}

/** The bridge with a server that answers its fetches; null leaves a fetch open, a string is an error. */
function connect(serve: (args: MirrorFetchParams) => MirrorFetchResult | string | null) {
  const inbox: Json[] = [];
  const bridge = createMirrorBridge(
    (message) => {
      const wire = JSON.parse(JSON.stringify(message)) as Json;
      if (wire.method !== BRIDGE_INBOUND_REQUEST_METHODS.toolCall) {
        inbox.push(wire);
        return;
      }
      const answer = serve(mirrorFetchParamsSchema.parse((wire.params as Json).arguments));
      if (answer === null) return;
      const result = { success: typeof answer !== "string", contentItems: [{ type: "inputText", text: typeof answer === "string" ? answer : JSON.stringify(answer) }] };
      setTimeout(() => bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: wire.id, result })), 0);
    },
    { retryDelayMs: 1, log: () => undefined },
  );
  return { bridge, inbox };
}

function marked(replayId: string, text = "a question"): PromptInput[] {
  return [
    { type: "text", text, mentions: [] },
    { type: "text", text: replayMarker(replayId, "alice"), mentions: [], visibility: "agent-only" },
  ];
}

describe("the mirror agent", () => {
  it("passes bb's checks for provider bridges", async () => {
    const records = toRecords(syntheticClaudeRows());
    const turn = rootTurns(records)[0]!;
    const end = records.find((record) => record.type === "turn/completed" && record.turnId === turn.turnId)!.seq;
    const held: RootTurn = { turnId: "turn_held", inputRequestId: null };
    const { bridge, inbox } = connect((args) => {
      if (args.replayId === "conf_turn") {
        const rest = records.filter((record) => record.seq > args.afterSeq && record.seq <= end);
        return rest.length === 0 ? null : ok(turn, rest);
      }
      if (args.replayId === "conf_held") {
        if (args.first !== true) return null;
        return ok(held, [
          { seq: 1, type: "turn/started", turnId: held.turnId, data: {} },
          { seq: 2, type: "item/started", turnId: held.turnId, data: { item: { type: "agentMessage", id: "m1", text: "" } } },
          { seq: 3, type: "item/agentMessage/delta", turnId: held.turnId, data: { itemId: "m1", delta: "still " } },
        ]);
      }
      return { ...NOTHING, status: "unknown" };
    });
    const transport: BridgeConformanceTransport = { send: (line) => bridge.handleLine(line), takeMessages: () => inbox.splice(0) as never };
    const report = await experimental_runBridgeConformance({
      transport,
      providerId: MIRROR_PROVIDER_ID,
      timeoutMs: 3_000,
      session: {
        cwd: "/tmp",
        promptInput: marked("conf_turn"),
        zeroWorkPromptInput: [{ type: "text", text: "typed in the copy", mentions: [] }],
        interruptiblePromptInput: marked("conf_held", "a long one"),
        icons: { pluginId: "multiplayer", names: [] },
      },
    });
    const text = experimental_formatConformanceReport(report);
    expect(report.results.filter((result) => result.status === "fail"), text).toEqual([]);
    expect(report.passed, text).toBe(true);
    const ran = new Set(report.results.filter((result) => result.status === "pass").map((result) => result.id));
    for (const id of ["session/start-identity", "turn/lifecycle", "events/schema-valid", "item/opens-before-delta", "stop/interrupt-settles-before-result"]) {
      expect(ran, `${id}\n${text}`).toContain(id);
    }
  });

  /** Start a thread with one message; the deltas it gives. */
  function run(serve: Parameters<typeof connect>[0], input: PromptInput[]) {
    const { bridge, inbox } = connect(serve);
    const options = { model: MIRROR_MODEL_ID, permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
    const call = (id: number, method: string, params: Json): void => bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    call(1, "thread/start", { threadId: "thr_copy", cwd: "/tmp", options, instructionMode: "append" });
    call(2, "turn/start", { threadId: "thr_copy", providerThreadId: "mirror_thr_copy", input, clientRequestId: "creq_2345678923", options });
    const deltas = (): ThreadDelta[] => inbox.filter((message) => message.method === THREAD_DELTA_NOTIFICATION_METHOD).flatMap((message) => (message.params as { deltas: ThreadDelta[] }).deltas);
    const settled = (): Promise<ThreadDelta> => until("the turn's end", () => deltas().find((delta) => delta.kind === "turn.boundary"));
    return { deltas, settled };
  }

  it("asks for a typed message's turn with bb's id for the message", async () => {
    const asked: MirrorFetchParams[] = [];
    const { settled } = run(
      (args) => {
        asked.push(args);
        return asked.length < 3 ? NOTHING : { ...NOTHING, status: "refused", message: "Alice is offline." };
      },
      [{ type: "text", text: "hi", mentions: [] }],
    );
    expect(await settled()).toMatchObject({ status: "failed" });
    expect(asked[0]).toMatchObject({ replayId: null, typed: { requestId: "creq_2345678923", text: "hi" }, first: true });
    expect(asked).toHaveLength(3);
  });

  it("does not take a marker a person typed for its own", async () => {
    const asked: MirrorFetchParams[] = [];
    const { settled } = run(
      (args) => {
        asked.push(args);
        return { ...NOTHING, status: "unknown" };
      },
      [{ type: "text", text: replayMarker("rp_stolen", "alice"), mentions: [] }],
    );
    await settled();
    expect(asked[0]!.replayId).toBeNull();
  });

  it("tries again when Relay does not answer, and gives up in the end", async () => {
    let calls = 0;
    const { settled } = run(() => {
      calls += 1;
      return "the plugin was reloaded";
    }, marked("rp_1"));
    expect(await settled()).toMatchObject({ status: "failed" });
    expect(calls).toBe(8);
  });
});
