// Frontend state shared by the message action, the edit chat window, and the
// layer that renders edited messages: small external stores read with
// useSyncExternalStore.
import { useSyncExternalStore } from "react";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { EditedMessage } from "./shared";

function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Where the selection was on screen, to place the window next to it. */
export interface Anchor {
  left: number;
  top: number;
  bottom: number;
}

/** One open edit chat window. */
export interface EditRequest {
  /** Unique per window. */
  key: number;
  /** Stacking order: the window raised last has the highest. */
  z: number;
  threadId: string;
  rowId: string;
  sourceSeqEnd: number | null;
  /** The highlighted text, or the whole message from the action bar. */
  selectedText: string;
  wholeMessage: boolean;
  /** The clean-answers rewrite the selection was made in, as shown, or null. */
  rewriteText: string | null;
  anchor: Anchor | null;
  /** The composer of the message's thread, for the pill that tells its agent. */
  composer: PluginComposerApi | null;
  /** Opens one of this plugin's panel tabs in the thread's side panel; false when declined. */
  openPanel: ((options: { actionId: string; title?: string; params?: PanelParams }) => boolean) | null;
}

/** What a side panel tab of an edit chat needs; persisted with the tab. */
export interface PanelParams {
  [key: string]: string | boolean;
  forkId: string;
  threadId: string;
  rowId: string;
  selectedText: string;
  wholeMessage: boolean;
}

/** Open windows, oldest first. */
const windowsStore = createStore<readonly EditRequest[]>([]);
let nextKey = 1;
let nextZ = 1;

export function openEditor(request: Omit<EditRequest, "key" | "z">) {
  windowsStore.set([...windowsStore.get(), { ...request, key: nextKey++, z: nextZ++ }]);
}

export function closeEditor(key: number) {
  windowsStore.set(windowsStore.get().filter((request) => request.key !== key));
}

/** Draws the window on top of the others; the DOM order stays, so nothing remounts or loses its scroll. */
export function raiseEditor(key: number) {
  const windows = windowsStore.get();
  const top = Math.max(0, ...windows.map((request) => request.z));
  const target = windows.find((request) => request.key === key);
  if (!target || (target.z === top && windows.filter((request) => request.z === top).length === 1)) return;
  const z = nextZ++;
  windowsStore.set(windows.map((request) => (request.key === key ? { ...request, z } : request)));
}

export function useEditWindows(): readonly EditRequest[] {
  return useSyncExternalStore(windowsStore.subscribe, windowsStore.get, windowsStore.get);
}

/** Edited messages by row id, for every thread seen on the page. */
const editsStore = createStore<ReadonlyMap<string, EditedMessage>>(new Map());

export function mergeEdits(list: readonly EditedMessage[]) {
  if (list.length === 0) return;
  const next = new Map(editsStore.get());
  for (const item of list) {
    if (item.versions > 0 && item.text !== null) next.set(item.rowId, item);
    else next.delete(item.rowId);
  }
  editsStore.set(next);
}

export function useEdits(): ReadonlyMap<string, EditedMessage> {
  return useSyncExternalStore(editsStore.subscribe, editsStore.get, editsStore.get);
}

export function editsNow(): ReadonlyMap<string, EditedMessage> {
  return editsStore.get();
}
