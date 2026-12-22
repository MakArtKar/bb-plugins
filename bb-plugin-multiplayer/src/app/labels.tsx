// Names over the messages of a teammate's thread, and of mine once someone else wrote in it.

import type { ExperimentalMessageMetadataProps, PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { useAuthor } from "./data.ts";

const NEW_MESSAGE_MS = 60_000;

function AuthorLabel({ message }: ExperimentalMessageMetadataProps) {
  const name = useAuthor(message.threadId, message.turnId, message.messageSeq, Date.now() - message.createdAt < NEW_MESSAGE_MS);
  if (name === null || (message.role === "user" && message.initiator !== "user")) return null;
  return <span className="text-xs text-muted-foreground">{message.role === "user" ? name : `${name}'s agent`}</span>;
}

export function registerLabels(app: PluginAppBuilder): void {
  app.slots.experimental_messageMetadata({ id: "author", placement: "above", component: AuthorLabel });
}
