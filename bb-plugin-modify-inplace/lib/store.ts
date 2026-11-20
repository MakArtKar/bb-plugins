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

/** One open edit chat. */
export interface EditRequest {
  /** Changes for every open, so reopening on the same message starts fresh. */
  key: number;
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
}

const requestStore = createStore<EditRequest | null>(null);
let nextKey = 1;

export function openEditor(request: Omit<EditRequest, "key">) {
  requestStore.set({ ...request, key: nextKey++ });
}

export function closeEditor() {
  requestStore.set(null);
}

export function useEditRequest(): EditRequest | null {
  return useSyncExternalStore(requestStore.subscribe, requestStore.get, requestStore.get);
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
