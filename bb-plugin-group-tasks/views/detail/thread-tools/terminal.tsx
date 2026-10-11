import { useEffect, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { errorMessage } from "../../../shared/errors.js";

const POLL_MS = 150;
const IDLE_POLL_MS = 1_000;
const TAIL_BYTES = 256 * 1024;

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

// One of the thread's terminal sessions, the same ones its own Terminal tab
// shows. Output is polled by sequence number; keystrokes and resizes go back
// through the SDK.
export function ThreadTerminal({ terminalId }: { terminalId: string }) {
  const sdk = useSdk();
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const style = getComputedStyle(host);
    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: 12,
      theme: {
        background: style.getPropertyValue("--terminal-background") || "#1e1e1e",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);

    let disposed = false;
    let nextSeq: number | null = null;
    let timer: number | undefined;

    const resize = () => {
      try {
        fit.fit();
      } catch {
        return;
      }
      void sdk.terminals
        .resize({ terminalId, cols: term.cols, rows: term.rows })
        .catch(() => {});
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();

    // Keystrokes go out one request at a time, in order; what arrives while
    // a request is in flight is batched into the next one.
    let pendingInput = "";
    let sending = false;
    const flushInput = async () => {
      if (sending) return;
      sending = true;
      while (pendingInput && !disposed) {
        const data = pendingInput;
        pendingInput = "";
        try {
          await sdk.terminals.input({
            terminalId,
            dataBase64: encodeBase64(data),
          });
        } catch (error) {
          setStatus(errorMessage(error));
        }
        // Poll right away so the echo shows without the idle delay.
        void poll();
      }
      sending = false;
    };
    const input = term.onData((data) => {
      pendingInput += data;
      void flushInput();
    });

    let polling = false;
    let finished = false;
    const poll = async () => {
      if (polling || finished) return;
      polling = true;
      window.clearTimeout(timer);
      let delay = POLL_MS;
      try {
        const output = await sdk.terminals.output(
          nextSeq === null
            ? { terminalId, tailBytes: TAIL_BYTES }
            : { terminalId, sinceSeq: nextSeq },
        );
        if (disposed) return;
        for (const chunk of output.chunks) {
          term.write(decodeBase64(chunk.dataBase64));
        }
        if (output.chunks.length === 0) delay = IDLE_POLL_MS;
        nextSeq = output.nextSeq;
        if (output.status === "exited" || output.status === "disconnected") {
          setStatus(
            output.status === "exited"
              ? `Process exited${output.exitCode === null ? "" : ` with code ${output.exitCode}`}.`
              : "Terminal disconnected.",
          );
          finished = true;
          polling = false;
          return;
        }
        setStatus(null);
      } catch (error) {
        if (disposed) return;
        setStatus(errorMessage(error));
        delay = IDLE_POLL_MS * 3;
      }
      polling = false;
      if (!disposed) timer = window.setTimeout(() => void poll(), delay);
    };
    void poll();

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      observer.disconnect();
      input.dispose();
      term.dispose();
    };
  }, [sdk, terminalId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#1e1e1e]">
      <div ref={hostRef} className="min-h-0 flex-1 p-1.5" />
      {status ? (
        <p className="shrink-0 border-t border-white/10 px-3 py-1 text-xs text-white/60">
          {status}
        </p>
      ) : null}
    </div>
  );
}
