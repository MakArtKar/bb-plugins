// bb-plugin-ios-simulator — frontend entry.
//
// Adds "iOS Simulator" to the thread right panel's Actions list. The tab shows
// the screen of one simulator device (an MJPEG stream in an <img>, see
// server.ts) and sends taps, swipes, hardware buttons, and typed keys back.
//
// Machine choice: simctl and axe run on a bb machine with Xcode (see
// server.ts). When more than one machine has Xcode, the tab shows a picker.
//
// Device choice: the device picked in the tab. When another device boots
// while the picked one is not running, the tab switches to it, so it follows
// a device that an agent boots. With no pick, the first booted device.
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, PointerEvent } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type PluginRpcClient,
  type PluginThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { Device, KeyName, Machine, rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const STREAM_URL = "/api/v1/plugins/ios-simulator/http/stream";
const POLL_MS = 5_000;
const SELECTED_KEY = "bb-plugin-ios-simulator:selected";
const MACHINE_KEY = "bb-plugin-ios-simulator:machine";
/** A pointer that moves less than this (share of the screen) is a tap. */
const TAP_SLOP = 0.015;
const TYPE_FLUSH_MS = 120;

const SPECIAL_KEYS: Record<string, KeyName> = {
  Enter: "return",
  Escape: "escape",
  Backspace: "backspace",
  Tab: "tab",
  ArrowRight: "right",
  ArrowLeft: "left",
  ArrowDown: "down",
  ArrowUp: "up",
};

type Rpc = PluginRpcClient<typeof rpcContract>;

// Outline glyphs for the toolbar; the host icon set has no house or power icon.
const HOME_PATH = "M3 10.5 12 3l9 7.5M5 9v11h5v-6h4v6h5V9";
const LOCK_PATH = "M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z";
const POWER_PATH = "M12 2v10M6.3 6.3a8 8 0 1 0 11.4 0";
const GLOBE_PATH = "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z";

function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useDevices(rpc: Rpc, threadId: string, preferredHost: string | null) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [hostId, setHostId] = useState<string | null>(null);
  const [axe, setAxe] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      const status = await rpc.call("status", { threadId, hostId: preferredHost });
      setDevices(status.devices);
      setMachines(status.machines);
      setHostId(status.hostId);
      setAxe(status.axe);
      setError(null);
    } catch (cause) {
      setError(message(cause));
    }
  }, [rpc, threadId, preferredHost]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  useRealtime("devices-changed", () => void refresh());
  return { devices, machines, hostId, axe, error, refresh };
}

function pickDevice(devices: Device[], selected: string | null): Device | null {
  return (
    devices.find((device) => device.udid === selected) ??
    devices.find((device) => device.state === "Booted") ??
    devices.find((device) => /iPhone/.test(device.name)) ??
    devices[0] ??
    null
  );
}

/** A device that booted since the previous list, if the shown one is not running. */
function newlyBooted(previous: Device[] | null, devices: Device[], shown: Device | null): Device | null {
  if (!previous || shown?.state === "Booted") return null;
  const wasBooted = new Set(previous.filter((device) => device.state === "Booted").map((device) => device.udid));
  return devices.find((device) => device.state === "Booted" && !wasBooted.has(device.udid)) ?? null;
}

interface Gesture {
  x: number;
  y: number;
  /** Pointer position in pixels inside the screen frame, for the tap ripple. */
  left: number;
  top: number;
  time: number;
}

interface Ripple {
  id: number;
  x: number;
  y: number;
}

function Screen({
  rpc,
  hostId,
  device,
  onError,
}: {
  rpc: Rpc;
  hostId: string;
  device: Device;
  onError: (error: string | null) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [ripples, setRipples] = useState<Ripple[]>([]);
  const gesture = useRef<Gesture | null>(null);
  const pending = useRef("");
  const pendingMode = useRef<"keys" | "paste">("keys");
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Keys go to a hidden textarea: bb moves typing outside of editable
  // elements into the thread composer.
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);
  const udid = device.udid;

  const image = useRef<HTMLImageElement>(null);

  useEffect(() => {
    setLoaded(false);
    const element = image.current;
    // Chromium keeps a multipart stream open after its <img> leaves the DOM;
    // clearing src closes the connection, and the server stops `axe`.
    return () => element?.removeAttribute("src");
  }, [hostId, udid, attempt]);

  const send = useCallback(
    (work: Promise<unknown>) => {
      work.then(() => onError(null)).catch((error) => onError(message(error)));
    },
    [onError],
  );

  const flushText = useCallback(() => {
    if (flushTimer.current) clearTimeout(flushTimer.current);
    flushTimer.current = null;
    const text = pending.current;
    const mode = pendingMode.current;
    pending.current = "";
    pendingMode.current = "keys";
    if (text) send(rpc.call("type", { hostId, udid, text, mode }));
  }, [rpc, send, hostId, udid]);

  useEffect(() => flushText, [flushText]);

  function scheduleFlush() {
    if (flushTimer.current) clearTimeout(flushTimer.current);
    flushTimer.current = setTimeout(flushText, TYPE_FLUSH_MS);
  }

  function normalized(event: PointerEvent<HTMLImageElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  function onPointerDown(event: PointerEvent<HTMLImageElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    keyboard.current?.focus({ preventScroll: true });
    const frame = event.currentTarget.parentElement!.getBoundingClientRect();
    gesture.current = {
      ...normalized(event),
      left: event.clientX - frame.left,
      top: event.clientY - frame.top,
      time: performance.now(),
    };
  }

  function onPointerUp(event: PointerEvent<HTMLImageElement>) {
    const start = gesture.current;
    gesture.current = null;
    if (!start) return;
    flushText();
    const end = normalized(event);
    if (Math.hypot(end.x - start.x, end.y - start.y) < TAP_SLOP) {
      const id = Date.now();
      setRipples((list) => [...list, { id, x: start.left, y: start.top }]);
      setTimeout(() => setRipples((list) => list.filter((ripple) => ripple.id !== id)), 500);
      send(rpc.call("tap", { hostId, udid, x: start.x, y: start.y }));
    } else {
      const duration = Math.min(2, Math.max(0.1, (performance.now() - start.time) / 1000));
      send(rpc.call("swipe", { hostId, udid, fromX: start.x, fromY: start.y, toX: end.x, toY: end.y, duration }));
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const special = SPECIAL_KEYS[event.key];
    if (special) {
      event.preventDefault();
      flushText();
      send(rpc.call("key", { hostId, udid, key: special }));
    } else if (event.key.length === 1) {
      event.preventDefault();
      pending.current += event.key;
      scheduleFlush();
    }
  }

  /** Text that bypasses keydown: paste, dictation, and IME input. Only a
   * paste goes through the device pasteboard (see server.ts). */
  function onInput(event: FormEvent<HTMLTextAreaElement>) {
    const text = event.currentTarget.value;
    event.currentTarget.value = "";
    if (!text) return;
    pending.current += text.slice(0, 2000 - pending.current.length);
    if ((event.nativeEvent as InputEvent).inputType === "insertFromPaste") {
      pendingMode.current = "paste";
      flushText();
    } else {
      scheduleFlush();
    }
  }

  return (
    <div
      className="relative flex h-full w-full items-center justify-center"
      title="Click to tap, drag to swipe. Type after a click."
    >
      <textarea
        ref={keyboard}
        aria-label={`${device.name} keyboard`}
        onKeyDown={onKeyDown}
        onInput={onInput}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className="pointer-events-none absolute left-0 top-0 size-px resize-none opacity-0"
      />
      <img
        ref={image}
        key={`${hostId}:${udid}:${attempt}`}
        src={`${STREAM_URL}?host=${encodeURIComponent(hostId)}&udid=${encodeURIComponent(udid)}&fps=15`}
        alt={`${device.name} screen`}
        draggable={false}
        onLoad={() => setLoaded(true)}
        onError={() => setTimeout(() => setAttempt((value) => value + 1), 1500)}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => (gesture.current = null)}
        className={cn(
          "block max-h-full max-w-full cursor-pointer select-none rounded-[2rem] border-4 border-neutral-800 bg-black object-contain shadow-lg",
          !loaded && "min-h-64 min-w-32",
          focused && "border-neutral-600",
        )}
      />
      {ripples.map((ripple) => (
        <span
          key={ripple.id}
          className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-white/60"
          style={{ left: ripple.x, top: ripple.y }}
        />
      ))}
      {!loaded && (
        <span className="pointer-events-none absolute text-xs text-neutral-400">Connecting…</span>
      )}
    </div>
  );
}

function SimulatorPanel({ threadId }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [preferredHost, setPreferredHost] = useState<string | null>(() => localStorage.getItem(MACHINE_KEY));
  const { devices, machines, hostId, axe, error, refresh } = useDevices(rpc, threadId, preferredHost);
  const available = machines.filter((machine) => machine.available);
  const [selected, setSelected] = useState<string | null>(() => localStorage.getItem(SELECTED_KEY));
  const [busy, setBusy] = useState<"boot" | "shutdown" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const device = devices ? pickDevice(devices, selected) : null;
  const booted = device?.state === "Booted";
  const previousDevices = useRef<Device[] | null>(null);

  function choose(udid: string) {
    setSelected(udid);
    localStorage.setItem(SELECTED_KEY, udid);
  }

  useEffect(() => {
    if (!devices) return;
    const follow = newlyBooted(previousDevices.current, devices, device);
    previousDevices.current = devices;
    if (follow) choose(follow.udid);
  }, [devices]);

  function chooseMachine(id: string) {
    setPreferredHost(id);
    localStorage.setItem(MACHINE_KEY, id);
  }

  async function power(kind: "boot" | "shutdown") {
    if (!device || !hostId) return;
    choose(device.udid);
    setBusy(kind);
    setActionError(null);
    try {
      await rpc.call(kind, { hostId, udid: device.udid });
    } catch (cause) {
      setActionError(message(cause));
    } finally {
      setBusy(null);
      void refresh();
    }
  }

  function switchLanguage() {
    if (!device || !hostId) return;
    rpc.call("switchLanguage", { hostId, udid: device.udid }).catch((cause) => setActionError(message(cause)));
  }

  function press(button: "home" | "lock") {
    if (!device || !hostId) return;
    rpc.call("button", { hostId, udid: device.udid, button }).catch((cause) => setActionError(message(cause)));
  }

  const shownError = actionError ?? error;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2">
        {available.length > 1 && (
          <select
            aria-label="Machine"
            className="h-8 min-w-0 max-w-40 rounded-md border border-input bg-transparent px-2 text-sm"
            value={hostId ?? ""}
            onChange={(event) => chooseMachine(event.target.value)}
          >
            {available.map((machine) => (
              <option key={machine.hostId} value={machine.hostId}>
                {machine.name}
              </option>
            ))}
          </select>
        )}
        <select
          aria-label="Simulator device"
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-sm"
          value={device?.udid ?? ""}
          onChange={(event) => choose(event.target.value)}
          disabled={!devices?.length}
        >
          {devices?.length === 0 && <option value="">No iOS simulators</option>}
          {devices?.map((item) => (
            <option key={item.udid} value={item.udid}>
              {item.state === "Booted" ? "● " : ""}
              {item.name} ({item.runtime})
            </option>
          ))}
        </select>
        {booted ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={switchLanguage}
              aria-label="Next keyboard language"
              disabled={!axe}
            >
              <Glyph d={GLOBE_PATH} />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => press("home")} aria-label="Home" disabled={!axe}>
              <Glyph d={HOME_PATH} />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => press("lock")} aria-label="Lock" disabled={!axe}>
              <Glyph d={LOCK_PATH} />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void power("shutdown")} disabled={busy !== null} aria-label="Shut down">
              <Glyph d={POWER_PATH} />
              {busy === "shutdown" ? "Stopping…" : null}
            </Button>
          </>
        ) : (
          <Button size="sm" onClick={() => void power("boot")} disabled={!device || busy !== null}>
            <Icon name="Play" className="size-4" />
            {busy === "boot" ? "Booting…" : "Boot"}
          </Button>
        )}
      </div>
      {shownError && (
        <p role="alert" className="border-b border-border px-3 py-1.5 text-xs text-destructive">
          {shownError}
        </p>
      )}
      {!axe && (
        <p className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          The screen and input need AXe. Install it with{" "}
          <code className="font-mono">brew install cameroncooke/axe/axe</code>.
        </p>
      )}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
        {devices === null ? (
          <p className="text-sm text-muted-foreground">Loading simulators…</p>
        ) : !hostId ? (
          <div className="max-w-xs text-center text-sm text-muted-foreground">
            <p>No connected bb machine has Xcode. Connect a Mac with Xcode in Settings → Machines.</p>
            {machines.map((machine) => (
              <p key={machine.hostId} className="mt-2 text-xs">
                {machine.name}: {machine.reason ?? "unavailable"}
              </p>
            ))}
          </div>
        ) : !device ? (
          <p className="max-w-xs text-center text-sm text-muted-foreground">
            No iOS simulators found. Install an iOS runtime in Xcode → Settings → Components.
          </p>
        ) : booted && axe ? (
          <Screen rpc={rpc} hostId={hostId} device={device} onError={setActionError} />
        ) : (
          <p className="max-w-xs text-center text-sm text-muted-foreground">
            {booted ? `${device.name} is running.` : busy === "boot" ? `Booting ${device.name}…` : `${device.name} is shut down.`}
          </p>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: "simulator",
    title: "iOS Simulator",
    layout: "flush",
    component: SimulatorPanel,
  });
});
