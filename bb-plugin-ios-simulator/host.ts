// Host entry: runs `xcrun simctl` and `axe` on the bb machine that has the
// simulators, which need not be the machine of the bb server.
//
// - Devices come from `xcrun simctl list`; boot and shutdown use simctl. A
//   simctl boot is headless, so no Simulator.app window is needed.
// - Taps, swipes, hardware buttons, and special keys go through `axe`
//   (https://github.com/cameroncooke/AXe). Coordinates arrive normalized to
//   0..1 and are scaled to screen points here. Pasted and non-ASCII text goes
//   through the device pasteboard and a Command-V paste.
// - The screen: `streamVideo` runs `axe stream-video --format mjpeg`, cuts the
//   output into JPEG frames, and sends each one to the server as a `frame`
//   signal. The call lasts as long as the stream.
// - A machine without macOS or Xcode answers `status` with `available: false`.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals, KEY_CODES, type Device, type HostStatus } from "./contract";

const XCRUN = "/usr/bin/xcrun";
// The bb daemon PATH often lacks Homebrew, so look in the usual places.
const AXE_CANDIDATES = ["/opt/homebrew/bin/axe", "/usr/local/bin/axe"];
const BOOT_TIMEOUT_MS = 180_000;
const COMMAND_TIMEOUT_MS = 30_000;
/** A stream call ends after this time; the server starts a new one. */
const STREAM_RENEW_MS = 20 * 60_000;
const MAX_STREAM_BUFFER = 16 * 1024 * 1024;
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

function requireAxe(): string {
  const axe = findAxe();
  if (!axe) throw new Error("AXe is not installed on this machine. Run: brew install cameroncooke/axe/axe");
  return axe;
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

async function status(): Promise<HostStatus> {
  const unavailable = (reason: string): HostStatus => ({ available: false, reason, axe: false, devices: [] });
  if (process.platform !== "darwin") return unavailable(`Not a Mac (${process.platform}).`);
  if (!existsSync(XCRUN)) return unavailable("Xcode is not installed.");
  try {
    return { available: true, reason: null, axe: findAxe() !== null, devices: await listDevices() };
  } catch (error) {
    // Command Line Tools without Xcode have xcrun but no simctl.
    return unavailable(`simctl failed: ${error instanceof Error ? error.message : String(error)}`);
  }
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

const screenSizes = new Map<string, { width: number; height: number }>();
const queues = new Map<string, Promise<unknown>>();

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

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    status: () => status(),
    boot: async ({ udid }) => {
      try {
        await run(XCRUN, ["simctl", "boot", udid]);
      } catch (error) {
        if (!/current state: Booted/i.test(String(error))) throw error;
      }
      await run(XCRUN, ["simctl", "bootstatus", udid], { timeout: BOOT_TIMEOUT_MS });
      screenSizes.delete(udid);
      return null;
    },
    shutdown: async ({ udid }) => {
      try {
        await run(XCRUN, ["simctl", "shutdown", udid]);
      } catch (error) {
        if (!/current state: Shutdown/i.test(String(error))) throw error;
      }
      screenSizes.delete(udid);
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
    streamVideo: ({ streamId, udid, fps }, context) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          requireAxe(),
          ["stream-video", "--udid", udid, "--format", "mjpeg", "--fps", String(fps), "--quality", "70", "--scale", "0.5"],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        let renew = false;
        // One frame in flight at a time; frames that arrive meanwhile are dropped.
        let sending = false;
        const stop = () => {
          if (child.exitCode === null) child.kill("SIGTERM");
        };
        const renewTimer = setTimeout(() => {
          renew = true;
          stop();
        }, STREAM_RENEW_MS);
        context.signal.addEventListener("abort", stop, { once: true });
        context.lifecycle.signal.addEventListener("abort", stop, { once: true });
        child.stdout!.on(
          "data",
          createMjpegParser((jpeg) => {
            if (sending || context.signal.aborted) return;
            sending = true;
            context
              .experimental_emitSignal("frame", { streamId, jpeg: jpeg.toString("base64") })
              .catch(() => undefined)
              .finally(() => (sending = false));
          }),
        );
        child.on("error", (error) => {
          clearTimeout(renewTimer);
          reject(error);
        });
        child.on("close", () => {
          clearTimeout(renewTimer);
          context.signal.removeEventListener("abort", stop);
          context.lifecycle.signal.removeEventListener("abort", stop);
          resolve({ renew: renew && !context.signal.aborted });
        });
      }),
  },
});
