// A line above the composer of a copy when the user cannot write there now.

import { useComposer, type PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { useThreadInfo } from "./data.ts";

function CopyNotice() {
  const { scope } = useComposer();
  const info = useThreadInfo(scope.kind === "thread" ? scope.threadId : null);
  if (info === null || info.kind !== "copy") return null;
  let text: string | null = null;
  if (info.visibility === "hidden") text = `${info.author} does not share this thread any more`;
  else if (info.visibility === "read-only") text = `${info.author} shares this thread read-only`;
  else if (info.writeBlocked !== null) text = `You cannot write here: ${info.writeBlocked}`;
  else if (!info.joined) text = "You are not in a team. Messages wait until you join";
  else if (!info.authorOnline) text = `${info.author} is offline. Messages wait until their bb is back`;
  return text === null ? null : <p className="px-3 py-2 text-xs text-muted-foreground">{text}</p>;
}

export function registerCopyNotice(app: PluginAppBuilder): void {
  app.composer.customize({ id: "copy-notice", scopes: ["thread"], banners: [{ id: "copy-notice", component: CopyNotice }] });
}
