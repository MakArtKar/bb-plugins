// bb-plugin-ios-simulator — backend entry.
//
// Shows an iOS Simulator device inside the thread right panel:
// - Devices come from `xcrun simctl list`; boot and shutdown use simctl. A
//   simctl boot is headless, so no Simulator.app window is needed.
// - The screen is an MJPEG stream from `axe stream-video`, re-served at
//   GET /api/v1/plugins/ios-simulator/http/stream?udid=… as
//   multipart/x-mixed-replace, so the panel shows it in a plain <img>.
// - Taps, swipes, hardware buttons, and special keys go through `axe`
//   (https://github.com/cameroncooke/AXe). The panel sends coordinates
//   normalized to 0..1; the server scales them to screen points. Pasted and
//   non-ASCII text goes through the device pasteboard and a Command-V paste.
// - Every bb agent thread gets a rule to use this panel instead of the
//   external Simulator.app (AGENT_INSTRUCTIONS).
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const XCRUN = "/usr/bin/xcrun";
// The bb server PATH often lacks Homebrew, so look in the usual places too.
const AXE_CANDIDATES = ["/opt/homebrew/bin/axe", "/usr/local/bin/axe"];
const DEVICES_CHANGED = "devices-changed";
const BOOT_TIMEOUT_MS = 180_000;
const COMMAND_TIMEOUT_MS = 30_000;
const MAX_STREAM_BUFFER = 16 * 1024 * 1024;
const BOUNDARY = "bbframe";

// Added to the instructions of every bb agent thread.
const AGENT_INSTRUCTIONS = `iOS Simulator rule: show iOS simulators in the bb iOS Simulator panel, not in the external Simulator.app.
- Boot a device headless: \`xcrun simctl boot <udid>\`, then \`xcrun simctl bootstatus <udid>\`. Do not run \`open -a Simulator\` and do not open Simulator.app in another way, unless the user asks for the external window.
- The panel shows the booted device: right panel → new tab → Actions → "iOS Simulator". After you start an app, tell the user to open this panel.
- Drive the UI with \`axe\` (tap, swipe, type, describe-ui, screenshot) and \`xcrun simctl\` (install, launch, io screenshot). Read the ios-simulator skill for details.`;

const udidSchema = z.string().regex(/^[0-9A-Fa-f-]{36}$/);
const unit = z.number().min(0).max(1);

const deviceSchema = z.object({
  udid: z.string(),
  name: z.string(),
  state: z.string(),
  runtime: z.string(),
});
export type Device = z.infer<typeof deviceSchema>;

export const BUTTONS = ["home", "lock", "side-button", "siri", "apple-pay"] as const;
// USB HID usage ids accepted by `axe key`.
const KEY_CODES = {
  return: 40,
  escape: 41,
  backspace: 42,
  tab: 43,
  right: 79,
  left: 80,
  down: 81,
  up: 82,
} as const;
export type KeyName = keyof typeof KEY_CODES;
const CONTROL_KEY = 224;
const COMMAND_KEY = 227;
const SPACE_KEY = 44;
const V_KEY = 25;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
// Russian ЙЦУКЕН letters → the US characters on the same physical keys.
const RUSSIAN_KEYS = "йцукенгшщзхъфывапролджэячсмитьбюё";
const US_KEYS = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const US_SHIFTED_KEYS = 'QWERTYUIOP{}ASDFGHJKL:"ZXCVBNM<>~';

/** Maps Russian letters to their key positions; other characters stay. */
export function toKeyPositions(text: string): string {
  let result = "";
  for (const char of text) {
    const lower = RUSSIAN_KEYS.indexOf(char);
    const upper = RUSSIAN_KEYS.indexOf(char.toLowerCase());
    if (lower >= 0) result += US_KEYS[lower];
    else if (upper >= 0) result += US_SHIFTED_KEYS[upper];
    else result += char;
  }
  return result;
}
const keyNames = Object.keys(KEY_CODES) as [KeyName, ...KeyName[]];

export const rpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: z.object({ axe: z.boolean(), devices: z.array(deviceSchema) }),
  },
  boot: { input: z.object({ udid: udidSchema }), output: z.null() },
  shutdown: { input: z.object({ udid: udidSchema }), output: z.null() },
  tap: { input: z.object({ udid: udidSchema, x: unit, y: unit }), output: z.null() },
  swipe: {
    input: z.object({
      udid: udidSchema,
      fromX: unit,
      fromY: unit,
      toX: unit,
      toY: unit,
      duration: z.number().min(0.05).max(5),
    }),
    output: z.null(),
  },
  button: { input: z.object({ udid: udidSchema, button: z.enum(BUTTONS) }), output: z.null() },
  type: {
    input: z.object({
      udid: udidSchema,
      text: z.string().min(1).max(2000),
      /** "keys" types printable ASCII as key presses; "paste" always pastes. */
      mode: z.enum(["keys", "paste"]),
    }),
    output: z.null(),
  },
  key: { input: z.object({ udid: udidSchema, key: z.enum(keyNames) }), output: z.null() },
  /** Control-Space: the next keyboard language of the device. */
  switchLanguage: { input: z.object({ udid: udidSchema }), output: z.null() },
});

interface RunResult {
  stdout: string;
  stderr: string;
}

function run(
  file: string,
  args: string[],
  options: { timeout?: number; input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: options.timeout ?? COMMAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: options.env },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr).trim() || error.message;
          reject(new Error(`${file.split("/").pop()} ${args[0]}: ${detail.slice(0, 500)}`));
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

function findAxe(): string | null {
  return AXE_CANDIDATES.find((path) => existsSync(path)) ?? null;
}

function runtimeName(identifier: string): string {
  // com.apple.CoreSimulator.SimRuntime.iOS-18-3 → iOS 18.3
  const match = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)$/.exec(identifier);
  return match ? `${match[1]} ${match[2]!.replace(/-/g, ".")}` : identifier;
}

async function listDevices(): Promise<Device[]> {
  const { stdout } = await run(XCRUN, ["simctl", "list", "-j", "devices", "available"]);
  const parsed = JSON.parse(stdout) as {
    devices?: Record<string, Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>>;
  };
  const devices: Device[] = [];
  for (const [runtime, entries] of Object.entries(parsed.devices ?? {})) {
    // Only iOS devices: watchOS, tvOS, and visionOS screens need other input.
    if (!/SimRuntime\.iOS-/.test(runtime)) continue;
    for (const entry of entries) {
      if (entry.isAvailable === false) continue;
      devices.push({ udid: entry.udid, name: entry.name, state: entry.state, runtime: runtimeName(runtime) });
    }
  }
  return devices;
}

/** Splits `axe stream-video --format mjpeg` output into JPEG frames. */
export function createMjpegParser(onFrame: (jpeg: Buffer) => void) {
  let buffer: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      const header = buffer.indexOf("Content-Length:");
      if (header < 0) break;
      const headerEnd = buffer.indexOf("\r\n\r\n", header);
      if (headerEnd < 0) break;
      const length = Number.parseInt(buffer.subarray(header + 15, headerEnd).toString("latin1").trim(), 10);
      const start = headerEnd + 4;
      if (!Number.isFinite(length) || length <= 0) {
        buffer = buffer.subarray(start);
        continue;
      }
      if (buffer.length < start + length) break;
      onFrame(buffer.subarray(start, start + length));
      buffer = buffer.subarray(start + length);
    }
    if (buffer.length > MAX_STREAM_BUFFER) buffer = Buffer.alloc(0);
  };
}

export default async function plugin(bb: BbPluginApi) {
  const streams = new Set<ChildProcess>();
  const screenSizes = new Map<string, { width: number; height: number }>();
  const queues = new Map<string, Promise<unknown>>();

  function requireAxe(): string {
    const axe = findAxe();
    if (!axe) throw new Error("AXe is not installed. Run: brew install cameroncooke/axe/axe");
    return axe;
  }

  /** Runs input commands of one device in order. */
  function enqueue<T>(udid: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(udid) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    queues.set(udid, next);
    return next.finally(() => {
      if (queues.get(udid) === next) queues.delete(udid);
    });
  }

  /** Screen size in points, read from the accessibility tree root. */
  async function screenSize(udid: string): Promise<{ width: number; height: number }> {
    const cached = screenSizes.get(udid);
    if (cached) return cached;
    const { stdout } = await run(requireAxe(), ["describe-ui", "--udid", udid]);
    const match = /\{\{[-\d.]+,\s*[-\d.]+\},\s*\{([\d.]+),\s*([\d.]+)\}\}/.exec(stdout);
    if (!match) throw new Error("Cannot read the simulator screen size.");
    const size = { width: Number(match[1]), height: Number(match[2]) };
    screenSizes.set(udid, size);
    return size;
  }

  async function axe(udid: string, args: string[]): Promise<null> {
    const path = requireAxe();
    await enqueue(udid, () => run(path, [...args, "--udid", udid]));
    return null;
  }

  // Typed characters go as key presses, like a hardware keyboard: `axe type`
  // sends the key codes of US characters, and Russian letters are sent as the
  // keys of their ЙЦУКЕН positions. The active iOS keyboard language decides
  // the letters (with Russian active, "wifi" becomes "Цшаш"), so the panel
  // can switch it. Other text goes through the device pasteboard, which takes
  // any Unicode. Typed characters do not use it: iOS adds spaces around each
  // pasted word.
  async function typeText(udid: string, text: string, mode: "keys" | "paste"): Promise<null> {
    const path = requireAxe();
    const keys = toKeyPositions(text);
    if (mode === "keys" && PRINTABLE_ASCII.test(keys)) {
      await enqueue(udid, () => run(path, ["type", "--stdin", "--udid", udid], { input: keys }));
      return null;
    }
    await enqueue(udid, async () => {
      // pbcopy reads stdin in the locale encoding; force UTF-8.
      await run(XCRUN, ["simctl", "pbcopy", udid], {
        input: text,
        env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
      });
      await run(path, ["key-combo", "--modifiers", String(COMMAND_KEY), "--key", String(V_KEY), "--udid", udid]);
    });
    return null;
  }

  function point(size: { width: number; height: number }, x: number, y: number): [string, string] {
    return [(x * size.width).toFixed(1), (y * size.height).toFixed(1)];
  }

  bb.rpc.register(rpcContract, {
    status: async () => ({ axe: findAxe() !== null, devices: await listDevices() }),
    boot: async ({ udid }) => {
      try {
        await run(XCRUN, ["simctl", "boot", udid]);
      } catch (error) {
        if (!/current state: Booted/i.test(String(error))) throw error;
      }
      bb.realtime.publish(DEVICES_CHANGED, { udid });
      await run(XCRUN, ["simctl", "bootstatus", udid], { timeout: BOOT_TIMEOUT_MS });
      screenSizes.delete(udid);
      bb.realtime.publish(DEVICES_CHANGED, { udid });
      return null;
    },
    shutdown: async ({ udid }) => {
      try {
        await run(XCRUN, ["simctl", "shutdown", udid]);
      } catch (error) {
        if (!/current state: Shutdown/i.test(String(error))) throw error;
      }
      screenSizes.delete(udid);
      bb.realtime.publish(DEVICES_CHANGED, { udid });
      return null;
    },
    tap: async ({ udid, x, y }) => {
      const [px, py] = point(await screenSize(udid), x, y);
      return axe(udid, ["tap", "-x", px, "-y", py]);
    },
    swipe: async ({ udid, fromX, fromY, toX, toY, duration }) => {
      const size = await screenSize(udid);
      const [sx, sy] = point(size, fromX, fromY);
      const [ex, ey] = point(size, toX, toY);
      return axe(udid, [
        "swipe", "--start-x", sx, "--start-y", sy, "--end-x", ex, "--end-y", ey,
        "--duration", duration.toFixed(2),
      ]);
    },
    button: ({ udid, button }) => axe(udid, ["button", button]),
    type: ({ udid, text, mode }) => typeText(udid, text, mode),
    switchLanguage: ({ udid }) =>
      axe(udid, ["key-combo", "--modifiers", String(CONTROL_KEY), "--key", String(SPACE_KEY)]),
    key: ({ udid, key }) => axe(udid, ["key", String(KEY_CODES[key])]),
  });

  bb.http.route("GET", "/stream", (c) => {
    const udid = udidSchema.safeParse(c.req.query("udid"));
    if (!udid.success) return c.text("bad udid", 400);
    const axePath = findAxe();
    if (!axePath) return c.text("AXe is not installed", 503);
    const fps = Math.min(30, Math.max(1, Number(c.req.query("fps")) || 15));

    const child = spawn(
      axePath,
      ["stream-video", "--udid", udid.data, "--format", "mjpeg", "--fps", String(fps), "--quality", "70", "--scale", "0.5"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    streams.add(child);
    const stop = () => {
      streams.delete(child);
      if (child.exitCode === null) child.kill("SIGTERM");
    };
    c.req.raw.signal.addEventListener("abort", stop, { once: true });

    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const parse = createMjpegParser((jpeg) => {
            // Drop frames when the viewer is slow; the next frame replaces them.
            if ((controller.desiredSize ?? 1) <= 0) return;
            const head = Buffer.from(
              `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
              "latin1",
            );
            controller.enqueue(new Uint8Array(Buffer.concat([head, jpeg, Buffer.from("\r\n", "latin1")])));
          });
          child.stdout!.on("data", parse);
          child.on("close", () => {
            streams.delete(child);
            try {
              controller.close();
            } catch {
              // Already cancelled by the viewer.
            }
          });
          child.on("error", (error) => {
            bb.log.warn(`stream for ${udid.data} failed: ${String(error)}`);
          });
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
    for (const child of streams) child.kill("SIGTERM");
    streams.clear();
  });
}
