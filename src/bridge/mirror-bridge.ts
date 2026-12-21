// The mirror agent: a provider bridge that runs in the host daemon and calls no
// model. It replays a teammate's turn in the copy of their thread.
//
// A message from this plugin carries an agent-only marker with a replay id. A
// message without one was typed by the user: its turn is the one Relay asked
// the thread's author for. Either way the bridge asks Relay for the turn's
// records through a bb tool call (item/tool/call -> mirror_fetch) and emits
// them as deltas.

import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  decodeToolCallResponsePayload,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  modelListParamsSchema,
  providerMaintenanceParamsSchema,
  runBridgeRequest,
  threadDeltaSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type PromptInput,
  type ProviderHealthResult,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { TurnReplayer, requestText, type CarriedItem } from "../mirror/replay.ts";
import {
  MIRROR_FETCH_TOOL,
  MIRROR_MODEL_ID,
  mirrorFetchResultSchema,
  parseReplayMarker,
  type MirrorFetchResult,
} from "../shared/wire.ts";

/** How long the server may hold a fetch open waiting for new source events. */
const FETCH_WAIT_MS = 15_000;
/** Failed fetches in a row before a turn is given up. */
const MAX_FETCH_FAILURES = 8;

export const MIRROR_MODEL = {
  id: MIRROR_MODEL_ID,
  displayName: "Teammate",
  description: "Shows a teammate's thread. No model runs.",
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Default" }],
  defaultReasoningEffort: "medium",
  isDefault: true,
} as const;

const HEALTH: ProviderHealthResult = {
  supported: true,
  health: {
    status: "ready",
    statusMessage: null,
    accountEmail: null,
    planLabel: null,
    installedVersion: null,
    minimumSupportedVersion: null,
    canInstall: false,
    canUpdate: false,
    loginCommand: null,
  },
};

type JsonRpcId = string | number;

interface ActiveTurn {
  aborted: boolean;
  replayer: TurnReplayer | null;
}

interface Session {
  threadId: string;
  providerThreadId: string;
  /** Last source seq this session replayed (0 after a restart). */
  cursor: number;
  carried: CarriedItem[];
  active: ActiveTurn | null;
}

export interface MirrorBridgeOptions {
  /** Delay between retries after a failed fetch. */
  retryDelayMs?: number;
  log?: (message: string) => void;
}

/**
 * A bridge instance. The module-level export wires one to stdio; tests build
 * their own with a captured `send`.
 */
export function createMirrorBridge(send: (message: Record<string, unknown>) => void, options: MirrorBridgeOptions = {}) {
  const sessions = new Map<string, Session>();
  const pendingCalls = new Map<string, { resolve(result: unknown): void }>();
  let requestCounter = 0;
  /** Numbers the bridge's own notes, so their ids never repeat in a session. */
  let localItemCounter = 0;
  const retryDelayMs = options.retryDelayMs ?? 2_000;
  const log = options.log ?? ((message: string) => process.stderr.write(`[multiplayer] ${message}\n`));

  const sendResult = (id: JsonRpcId, result: unknown) => send({ jsonrpc: "2.0", id, result });
  const sendError = (id: JsonRpcId, code: number, message: string, data?: unknown) =>
    send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  const notify = (method: string, params: Record<string, unknown>) => send({ jsonrpc: "2.0", method, params });

  function emit(threadId: string, deltas: ThreadDelta[]): void {
    const valid: ThreadDelta[] = [];
    for (const delta of deltas) {
      const parsed = threadDeltaSchema.safeParse(delta);
      if (parsed.success) valid.push(parsed.data as ThreadDelta);
      else log(`dropping invalid ${delta.kind} delta: ${JSON.stringify(parsed.error.issues).slice(0, 400)}`);
    }
    if (valid.length > 0) notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId, deltas: valid });
  }

  function openSession(threadId: string, providerThreadId: string): Session {
    const session: Session = { threadId, providerThreadId, cursor: 0, carried: [], active: null };
    sessions.set(threadId, session);
    notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, { threadId, providerThreadId });
    emit(threadId, [{ kind: "session.reset" }]);
    return session;
  }

  function callFetch(
    session: Session,
    args: { replayId: string | null; typed?: { requestId: string; text: string }; afterSeq: number; waitMs: number; first: boolean },
  ): Promise<MirrorFetchResult | { status: "error"; message: string }> {
    requestCounter += 1;
    const id = `multiplayer-${requestCounter}`;
    const response = new Promise<unknown>((resolve) => pendingCalls.set(id, { resolve }));
    send({
      jsonrpc: "2.0",
      id,
      method: BRIDGE_INBOUND_REQUEST_METHODS.toolCall,
      params: {
        providerThreadId: session.providerThreadId,
        threadId: session.threadId,
        turnId: null,
        callId: id,
        tool: MIRROR_FETCH_TOOL,
        arguments: args,
      },
    });
    return response.then((message) => {
      const record = message as { error?: { message?: string }; result?: unknown };
      if (record.error !== undefined) {
        return failure(`tool call failed: ${record.error.message ?? "unknown error"}`);
      }
      const decoded = decodeToolCallResponsePayload(record.result);
      if (decoded.isError) return failure(decoded.content.slice(0, 500));
      let json: unknown;
      try {
        json = JSON.parse(decoded.content);
      } catch {
        return failure("fetch answer was not JSON");
      }
      const parsed = mirrorFetchResultSchema.safeParse(json);
      return parsed.success ? parsed.data : failure("fetch answer did not match the schema");
    });
  }

  function failure(message: string): { status: "error"; message: string } {
    return { status: "error", message };
  }

  /** Ends a turn that has no source turn. */
  function placeholderReplayer(): TurnReplayer {
    localItemCounter += 1;
    return new TurnReplayer({ rootTurnId: `note-${Date.now().toString(36)}-${localItemCounter}`, inputRequestId: null });
  }

  async function runReplay(session: Session, turn: ActiveTurn, source: { replayId: string } | { replayId: null; typed: { requestId: string; text: string } }): Promise<void> {
    let afterSeq = session.cursor;
    let failures = 0;
    let replayer: TurnReplayer | null = null;
    const finish = (deltas: ThreadDelta[]) => {
      if (!turn.aborted) emit(session.threadId, deltas);
    };
    const stop = (status: "completed" | "failed" | "interrupted", note?: string) => finish((replayer ?? placeholderReplayer()).abort(status, note));
    while (!turn.aborted) {
      const result = await callFetch(session, {
        ...source,
        afterSeq,
        waitMs: FETCH_WAIT_MS,
        first: replayer === null,
      });
      if (turn.aborted) return;
      if (result.status === "error") {
        failures += 1;
        log(`fetch failed (${failures}/${MAX_FETCH_FAILURES}): ${result.message}`);
        if (failures >= MAX_FETCH_FAILURES) {
          stop("failed", `This turn could not be loaded: ${result.message}`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        continue;
      }
      failures = 0;
      if (result.status === "refused") {
        stop("failed", result.message ?? "The message was not sent.");
        break;
      }
      if (result.status === "unknown") {
        stop("completed");
        break;
      }
      if (result.rootTurnId === null) continue; // waiting for the author to give the turn
      if (replayer === null) {
        replayer = new TurnReplayer({ rootTurnId: result.rootTurnId, inputRequestId: result.inputRequestId, carried: session.carried });
        turn.replayer = replayer;
      }
      finish(replayer.push(result.records));
      // Relay may move the start back to the turn's own, so follow its position.
      afterSeq = result.lastSeq;
      if (replayer.done) break;
      if (result.status === "end") {
        // The author went offline in the middle. The rest comes in a later turn.
        stop("completed");
        break;
      }
    }
    if (replayer !== null) {
      session.cursor = Math.max(session.cursor, replayer.cursor);
      session.carried = replayer.carriedOut();
    }
  }

  function startTurn(session: Session, input: readonly PromptInput[], clientRequestId: string): void {
    emit(session.threadId, [{ kind: "input.accepted", clientRequestId }, { kind: "turn.open" }]);
    // Only an agent-only part can carry the marker: people may quote one.
    const replayId = input
      .map((part) => (part.type === "text" && part.visibility === "agent-only" ? parseReplayMarker(part.text) : null))
      .filter((marker) => marker !== null)
      .at(-1)?.replayId;
    const turn: ActiveTurn = { aborted: false, replayer: null };
    session.active = turn;
    void runReplay(
      session,
      turn,
      replayId === undefined ? { replayId: null, typed: { requestId: clientRequestId, text: requestText(input).slice(0, 100_000) } } : { replayId },
    )
      .catch((error: unknown) => {
        log(`replay crashed: ${error instanceof Error ? error.stack : String(error)}`);
        if (!turn.aborted) {
          emit(session.threadId, (turn.replayer ?? placeholderReplayer()).abort("failed", "This turn could not be shown."));
        }
      })
      .finally(() => {
        if (session.active === turn) session.active = null;
      });
  }

  const handlers: Record<string, (id: JsonRpcId, params: unknown) => void> = {
    [BRIDGE_REQUEST_METHODS.initialize]: (id, params) => {
      const parsed = initializeParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid initialize params", parsed.error.issues);
      sendResult(id, {
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        capabilities: {
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          sessionRestore: true,
          threadArchive: false,
          threadRename: false,
          threadGoalClear: false,
          fork: "none",
          approvalEnforcedBy: "runtime",
          steerMode: "queue",
        },
      });
    },
    [BRIDGE_REQUEST_METHODS.modelList]: (id, params) => {
      const parsed = modelListParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid model/list params", parsed.error.issues);
      sendResult(id, { models: [{ ...MIRROR_MODEL, model: MIRROR_MODEL_ID }], selectedOnlyModels: [] });
    },
    [BRIDGE_REQUEST_METHODS.providerHealth]: (id, params) => {
      const parsed = providerMaintenanceParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid provider/health params", parsed.error.issues);
      sendResult(id, HEALTH);
    },
    [BRIDGE_REQUEST_METHODS.threadStart]: (id, params) => {
      const parsed = threadStartParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid thread/start params", parsed.error.issues);
      const providerThreadId = `mirror_${parsed.data.threadId}`;
      sendResult(id, { providerThreadId, sessionRestorable: true });
      // The runtime sends every prompt, the first one included, as turn/start.
      openSession(parsed.data.threadId, providerThreadId);
    },
    [BRIDGE_REQUEST_METHODS.threadResume]: (id, params) => {
      const parsed = threadResumeParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid thread/resume params", parsed.error.issues);
      sendResult(id, { providerThreadId: parsed.data.providerThreadId, sessionRestorable: true });
      openSession(parsed.data.threadId, parsed.data.providerThreadId);
    },
    [BRIDGE_REQUEST_METHODS.turnStart]: (id, params) => {
      const parsed = turnStartParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid turn/start params", parsed.error.issues);
      const session = sessions.get(parsed.data.threadId);
      if (session === undefined) {
        return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, `No session for thread ${parsed.data.threadId}; send thread/start or thread/resume first`);
      }
      sendResult(id, {});
      startTurn(session, parsed.data.input, parsed.data.clientRequestId);
    },
    [BRIDGE_REQUEST_METHODS.turnSteer]: (id, params) => {
      const parsed = turnSteerParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid turn/steer params", parsed.error.issues);
      sendError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, "A teammate's turn cannot be steered");
    },
    [BRIDGE_REQUEST_METHODS.threadStop]: (id, params) => {
      const parsed = threadStopParamsSchema.safeParse(params);
      if (!parsed.success) return sendError(id, BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid thread/stop params", parsed.error.issues);
      const session = sessions.get(parsed.data.threadId);
      const active = session?.active ?? null;
      if (session !== undefined && active !== null && parsed.data.intent === "interrupt") {
        const deltas = (active.replayer ?? placeholderReplayer()).abort("interrupted");
        emit(session.threadId, deltas);
        if (active.replayer !== null) {
          session.cursor = Math.max(session.cursor, active.replayer.cursor);
          session.carried = active.replayer.carriedOut();
        }
      }
      if (active !== null) active.aborted = true;
      if (session !== undefined) session.active = null;
      if (parsed.data.intent === "release") sessions.delete(parsed.data.threadId);
      sendResult(id, {});
    },
  };

  function handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) return;
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof method !== "string") {
      if (typeof id === "string") {
        const pending = pendingCalls.get(id);
        if (pending !== undefined) {
          pendingCalls.delete(id);
          pending.resolve(message);
        }
      }
      return;
    }
    if (typeof id !== "string" && typeof id !== "number") return;
    const handler = handlers[method];
    if (handler === undefined) {
      sendError(id, BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
    }
    runBridgeRequest({
      request: { id, method, params },
      sendError: (requestId: JsonRpcId, code: number, text: string, data?: unknown) => sendError(requestId, code, text, data),
      handleRequest: async (request) => handler(request.id, request.params),
    });
  }

  return { handleLine, sessions };
}

let stdioBridge: ReturnType<typeof createMirrorBridge> | null = null;

export const experimental_providerBridge = experimental_defineProviderBridge({
  start() {
    const io = createBridgeIo<Record<string, unknown>>();
    stdioBridge = createMirrorBridge((message) => io.send({ jsonrpc: "2.0", ...message }));
  },
  handleLine(line: string) {
    stdioBridge?.handleLine(line);
  },
});
