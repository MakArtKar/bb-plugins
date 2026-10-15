// Shared contracts of the ios-simulator plugin.
//
// The host contract is served by host.ts on each bb machine; only a Mac with
// Xcode answers `status` with `available: true`. server.ts picks a machine and
// forwards the panel's calls to it.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const udidSchema = z.string().regex(/^[0-9A-Fa-f-]{36}$/);
const unit = z.number().min(0).max(1);

export const deviceSchema = z.object({
  udid: z.string(),
  name: z.string(),
  state: z.string(),
  runtime: z.string(),
});
export type Device = z.infer<typeof deviceSchema>;

export const BUTTONS = ["home", "lock", "side-button", "siri", "apple-pay"] as const;
// USB HID usage ids accepted by `axe key`.
export const KEY_CODES = {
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
const keyNames = Object.keys(KEY_CODES) as [KeyName, ...KeyName[]];

/** The device commands, the same for the panel → server and server → host hops. */
export const deviceMethods = {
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
} as const;

export const hostStatusSchema = z.object({
  /** False on hosts without macOS and Xcode; `reason` tells why. */
  available: z.boolean(),
  reason: z.string().nullable(),
  axe: z.boolean(),
  devices: z.array(deviceSchema),
});
export type HostStatus = z.infer<typeof hostStatusSchema>;

export const hostContract = defineRpcContract({
  status: { input: z.null(), output: hostStatusSchema },
  ...deviceMethods,
  /**
   * Streams the screen as `frame` signals until the call is aborted, `axe`
   * exits (`renew: false`), or the call has run for a while (`renew: true`;
   * the caller starts a new call to stay under the host call time limit).
   */
  streamVideo: {
    input: z.object({ streamId: z.string().min(1).max(64), udid: udidSchema, fps: z.number().int().min(1).max(30) }),
    output: z.object({ renew: z.boolean() }),
  },
});

export const hostSignals = {
  /** One JPEG frame of a `streamVideo` call, base64-encoded. */
  frame: { payload: z.object({ streamId: z.string(), jpeg: z.string() }) },
} as const;
