// "На доску" under a reply: pick the GenUI blocks and the board they go to.
import { useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { contract } from "../contract";
import { useBoards } from "./boards";

export interface Block { language: "ui" | "app"; code: string; title: string }
interface Request { threadId: string; blocks: Block[] }

/** The ```ui and ```app fences of a reply, outside any other fence. */
export function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let open: { fence: string; language: string; lines: string[] } | null = null;
  for (const line of text.split("\n")) {
    if (open === null) {
      const start = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
      if (start) open = { fence: start[1]!, language: start[2]!, lines: [] };
    } else if (new RegExp(`^ {0,3}${open.fence[0]}{${open.fence.length},}\\s*$`).test(line)) {
      const code = open.lines.join("\n");
      if ((open.language === "ui" || open.language === "app") && code.trim() !== "") {
        const title = (open.language === "ui" ? /\bCard\(\s*"((?:[^"\\]|\\.)+)"/ : /<title>([^<]+)/i).exec(code)?.[1];
        blocks.push({ language: open.language, code, title: title ?? `Блок ${blocks.length + 1}` });
      }
      open = null;
    } else open.lines.push(line);
  }
  return blocks;
}

let request: Request | null = null;
const listeners = new Set<() => void>();
const set = (next: Request | null) => { request = next; for (const listener of listeners) listener(); };
export const openSaveToBoard = (next: Request) => set(next);

export function SaveToBoard() {
  const current = useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => request);
  return (
    <Dialog open={current !== null} onOpenChange={(open: boolean) => { if (!open) set(null); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Сохранить на доску</DialogTitle></DialogHeader>
        {current === null ? null : <Picker request={current} />}
      </DialogContent>
    </Dialog>
  );
}

function Picker({ request: { threadId, blocks } }: { request: Request }) {
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const { data } = useBoards();
  const [picked, setPicked] = useState(() => new Set(blocks.map((_, i) => i)));
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (board: string | null) => {
    setBusy(true);
    try {
      const id = board ?? (await rpc.call("board_create", { name })).id;
      for (const [i, { language, code, title }] of blocks.entries()) if (picked.has(i)) await rpc.call("card_add", { board: id, card: { kind: "genui", language, code, title, threadId } });
      set(null);
      toast.success("Сохранено на доску", { action: { label: "Открыть", onClick: () => navigate.toPluginPanel("boards", { subPath: id }) } });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  const disabled = busy || picked.size === 0;
  return (
    <div className="space-y-4 text-sm">
      {blocks.length === 1 ? null : (
        <fieldset className="space-y-1">
          {blocks.map((block, i) => (
            <label key={i} className="flex items-center gap-2">
              <input type="checkbox" checked={picked.has(i)} onChange={() => setPicked((now) => { const next = new Set(now); if (!next.delete(i)) next.add(i); return next; })} />
              <span className="truncate">{block.title}</span>
            </label>
          ))}
        </fieldset>
      )}
      <ul className="max-h-64 overflow-auto rounded-md border border-border empty:hidden">
        {data?.boards.map((b) => <li key={b.id}><button type="button" disabled={disabled} onClick={() => void save(b.id)} className="w-full cursor-pointer truncate px-3 py-1.5 text-left hover:bg-state-hover disabled:opacity-50">{b.name}</button></li>)}
      </ul>
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void save(null); }}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Новая доска" aria-label="Новая доска" />
        <Button type="submit" disabled={disabled || name.trim() === ""}>Создать</Button>
      </form>
    </div>
  );
}
