// The parts of bb.sdk the other modules use, type-checked against the SDK.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { EventsReader } from "../share/feed.ts";
import type { AuthorSdk } from "../share/sharing.ts";

type Sdk = BbPluginApi["sdk"];

/** Event types are plain strings here: a teammate's bb may know others. */
export function eventsReader(sdk: Sdk): EventsReader {
  return { list: (args) => sdk.threads.events.list(args as Parameters<Sdk["threads"]["events"]["list"]>[0]) };
}

export function authorSdk(sdk: Sdk): AuthorSdk {
  const { threads, projects } = sdk;
  return {
    threads: {
      list: (args) => threads.list(args),
      get: (args) => threads.get(args),
      events: eventsReader(sdk),
      getPluginMetadata: (args) => threads.getPluginMetadata(args),
      updatePluginMetadata: (args) => threads.updatePluginMetadata(args),
      experimental_listPluginMetadata: async (args) => (await threads.experimental_listPluginMetadata(args)).threads,
    },
    projects: { list: () => projects.list() },
  };
}
