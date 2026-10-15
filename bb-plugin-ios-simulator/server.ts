// bb-plugin-ios-simulator — backend entry.
//
// Shows an iOS Simulator device inside the thread right panel. simctl and axe
// run on a bb machine through the host entry (host.ts), so the bb server can
// run on another machine (for example a Linux server) than the Mac with the
// simulators.
// - Machine choice: every connected machine is asked for `status`; only Macs
//   with Xcode are available. The panel's pick wins, then the machine of the
//   thread's environment, then the first available machine.
// - The screen: GET /api/v1/plugins/ios-simulator/http/stream?host=…&udid=…
//   starts a `streamVideo` host call. Its `frame` signals are re-served as
//   multipart/x-mixed-replace, so the panel shows them in a plain <img>.
//   Closing the response aborts the host call, which stops `axe`.
// - Every bb agent thread gets a rule to use this panel instead of the
//   external Simulator.app (AGENT_INSTRUCTIONS).
import { randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { deviceMethods, deviceSchema, hostContract, hostSignals, udidSchema } from "./contract";

export { BUTTONS, type Device, type KeyName } from "./contract";

const DEVICES_CHANGED = "devices-changed";
const STATUS_TIMEOUT_MS = 10_000;
const BOOT_TIMEOUT_MS = 200_000;
/** Above the host's 20-minute renew time. */
const STREAM_CALL_TIMEOUT_MS = 25 * 60_000;
const BOUNDARY = "bbframe";

// Added to the instructions of every bb agent thread.
const AGENT_INSTRUCTIONS = `iOS Simulator rule: show iOS simulators in the bb iOS Simulator panel, not in the external Simulator.app.
- Boot a device headless: \`xcrun simctl boot <udid>\`, then \`xcrun simctl bootstatus <udid>\`. Do not run \`open -a Simulator\` and do not open Simulator.app in another way, unless the user asks for the external window.
- The panel shows the booted device: right panel → new tab → Actions → "iOS Simulator". After you start an app, tell the user to open this panel.
- Drive the UI with \`axe\` (tap, swipe, type, describe-ui, screenshot) and \`xcrun simctl\` (install, launch, io screenshot). Read the ios-simulator skill for details.
- Simulators live on a Mac machine with Xcode. If this thread runs on another machine (no \`xcrun\`), tell the user; do not try to install Xcode there.`;

const hostIdSchema = z.string().min(1).max(200);

/** A device method with the machine that runs it. */
function routed<Shape extends z.ZodRawShape, Output extends z.ZodType>(method: { input: z.ZodObject<Shape>; output: Output }) {
  return { input: method.input.extend({ hostId: hostIdSchema }), output: method.output };
}

const machineSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  available: z.boolean(),
  reason: z.string().nullable(),
});
export type Machine = z.infer<typeof machineSchema>;

export const rpcContract = defineRpcContract({
  status: {
    input: z.object({ threadId: z.string().nullable(), hostId: hostIdSchema.nullable() }),
    output: z.object({
      machines: z.array(machineSchema),
      /** The machine shown; null when no machine has Xcode. */
      hostId: z.string().nullable(),
      axe: z.boolean(),
      devices: z.array(deviceSchema),
    }),
  },
  boot: routed(deviceMethods.boot),
  shutdown: routed(deviceMethods.shutdown),
  tap: routed(deviceMethods.tap),
  swipe: routed(deviceMethods.swipe),
  button: routed(deviceMethods.button),
  type: routed(deviceMethods.type),
  key: routed(deviceMethods.key),
  switchLanguage: routed(deviceMethods.switchLanguage),
});

type Frame = (jpeg: Buffer) => void;

export default async function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
  const viewers = new Map<string, Frame>();
  const streams = new Set<AbortController>();

  host.experimental_onSignal("frame", ({ payload }) => {
    viewers.get(payload.streamId)?.(Buffer.from(payload.jpeg, "base64"));
  });

  async function threadHostId(threadId: string | null): Promise<string | null> {
    if (!threadId) return null;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (!thread.environmentId) return null;
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      return environment.hostId ?? null;
    } catch {
      return null;
    }
  }

  async function status(threadId: string | null, preferred: string | null) {
    const [hosts, threadHost] = await Promise.all([bb.sdk.hosts.list(), threadHostId(threadId)]);
    const connected = hosts.filter((entry) => entry.status === "connected");
    const answers = await Promise.all(
      connected.map(async (entry) => {
        try {
          return await host.call("status", null, { hostId: entry.id, timeoutMs: STATUS_TIMEOUT_MS });
        } catch (error) {
          return { available: false, reason: error instanceof Error ? error.message : String(error), axe: false, devices: [] };
        }
      }),
    );
    const machines = connected.map((entry, index) => ({
      hostId: entry.id,
      name: entry.name,
      available: answers[index]!.available,
      reason: answers[index]!.reason,
    }));
    const index = [preferred, threadHost]
      .map((hostId) => connected.findIndex((entry, at) => entry.id === hostId && answers[at]!.available))
      .find((at) => at >= 0) ?? answers.findIndex((answer) => answer.available);
    const shown = index >= 0 ? answers[index]! : null;
    return {
      machines,
      hostId: index >= 0 ? connected[index]!.id : null,
      axe: shown?.axe ?? false,
      devices: shown?.devices ?? [],
    };
  }

  /** Forwards one device method to its machine. */
  function forward<Name extends keyof typeof deviceMethods>(name: Name, timeoutMs?: number) {
    return async ({ hostId, ...input }: { hostId: string } & Record<string, unknown>) => {
      // The input is validated against the same schema on both hops.
      await host.call(name, input as never, { hostId, timeoutMs });
      return null;
    };
  }

  bb.rpc.register(rpcContract, {
    status: ({ threadId, hostId }) => status(threadId, hostId),
    boot: async ({ hostId, udid }) => {
      try {
        await host.call("boot", { udid }, { hostId, timeoutMs: BOOT_TIMEOUT_MS });
      } finally {
        bb.realtime.publish(DEVICES_CHANGED, { udid });
      }
      return null;
    },
    shutdown: async ({ hostId, udid }) => {
      await host.call("shutdown", { udid }, { hostId });
      bb.realtime.publish(DEVICES_CHANGED, { udid });
      return null;
    },
    tap: forward("tap"),
    swipe: forward("swipe"),
    button: forward("button"),
    type: forward("type"),
    key: forward("key"),
    switchLanguage: forward("switchLanguage"),
  });

  bb.http.route("GET", "/stream", (c) => {
    const udid = udidSchema.safeParse(c.req.query("udid"));
    const hostId = hostIdSchema.safeParse(c.req.query("host"));
    if (!udid.success || !hostId.success) return c.text("bad udid or host", 400);
    const fps = Math.min(30, Math.max(1, Math.round(Number(c.req.query("fps")) || 15)));
    const streamId = randomUUID();
    const abort = new AbortController();
    streams.add(abort);
    const stop = () => {
      viewers.delete(streamId);
      streams.delete(abort);
      abort.abort();
    };
    c.req.raw.signal.addEventListener("abort", stop, { once: true });

    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          viewers.set(streamId, (jpeg) => {
            // Drop frames when the viewer is slow; the next frame replaces them.
            if ((controller.desiredSize ?? 1) <= 0) return;
            const head = Buffer.from(
              `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
              "latin1",
            );
            controller.enqueue(new Uint8Array(Buffer.concat([head, jpeg, Buffer.from("\r\n", "latin1")])));
          });
          void (async () => {
            try {
              for (;;) {
                const { renew } = await host.call(
                  "streamVideo",
                  { streamId, udid: udid.data, fps },
                  { hostId: hostId.data, signal: abort.signal, timeoutMs: STREAM_CALL_TIMEOUT_MS },
                );
                if (!renew || abort.signal.aborted) break;
              }
            } catch (error) {
              if (!abort.signal.aborted) bb.log.warn(`stream for ${udid.data} failed: ${String(error)}`);
            }
            stop();
            try {
              controller.close();
            } catch {
              // Already cancelled by the viewer.
            }
          })();
        },
        cancel: stop,
      },
      { highWaterMark: 2 },
    );
    return new Response(body, {
      headers: {
        "content-type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
        "cache-control": "no-store",
      },
    });
  });

  bb.agents.configure(() => ({ tools: [], skills: ["ios-simulator"], instructions: AGENT_INSTRUCTIONS }));

  bb.onDispose(() => {
    for (const abort of streams) abort.abort();
    streams.clear();
    viewers.clear();
  });
}
