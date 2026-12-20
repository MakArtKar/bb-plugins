import { lazy, Suspense, useState, type FormEvent } from "react";
import { experimental_useRpcQuery as useRpcQuery, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { contract } from "../contract";

// Excalidraw and the GenUI renderer load only when a board opens.
const Board = lazy(() => import("./board"));

export const useBoards = () => useRpcQuery({ contract, method: "boards_list", input: null });

export function useBoardTitle({ subPath }: { subPath: string }) {
  const { data } = useBoards();
  const name = data?.boards.find((b) => b.id === subPath)?.name;
  return name === undefined ? null : { title: name };
}

export function BoardsPage({ subPath }: { subPath: string }) {
  if (subPath === "") return <BoardList />;
  return (
    <Suspense fallback={<p className="p-5 text-sm text-muted-foreground">Открываю доску…</p>}>
      <Board key={subPath} boardId={subPath} />
    </Suspense>
  );
}

function BoardList() {
  const { data, error } = useBoards();
  const rpc = useRpc<typeof contract>();
  const navigate = useBbNavigate();
  const [name, setName] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const open = (id: string) => navigate.toPluginPanel("boards", { subPath: id });
  const attempt = (work: Promise<unknown>) => work.then(() => setFailure(null), (cause: Error) => setFailure(cause.message));
  const create = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() !== "") void attempt(rpc.call("board_create", { name }).then(({ id }) => open(id)));
  };
  return (
    <div className="h-full overflow-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <form onSubmit={create} className="flex gap-2">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Название новой доски" aria-label="Название новой доски" />
          <Button type="submit" disabled={name.trim() === ""}>Создать</Button>
        </form>
        {failure ?? error?.message ? <p role="alert" className="text-sm text-destructive">{failure ?? error?.message}</p> : null}
        <ul className="divide-y divide-border rounded-lg border border-border">
          {data?.boards.map((board) => (
            <li key={board.id} className="flex items-center gap-2 px-3 py-1.5">
              <button type="button" onClick={() => open(board.id)} className="min-w-0 flex-1 cursor-pointer truncate py-1 text-left text-sm hover:underline">{board.name}</button>
              <span className="text-xs text-muted-foreground">{new Date(board.updatedAt).toLocaleString()}</span>
              <Button variant="ghost" size="icon" aria-label={`Переименовать «${board.name}»`} onClick={() => {
                const next = window.prompt("Название доски", board.name);
                if (next?.trim()) void attempt(rpc.call("board_rename", { id: board.id, name: next }));
              }}><Icon name="Edit" className="size-4" /></Button>
              <Button variant="ghost" size="icon" aria-label={`Удалить «${board.name}»`} onClick={() => {
                if (window.confirm(`Удалить доску «${board.name}» со всем содержимым?`)) void attempt(rpc.call("board_delete", { id: board.id }));
              }}><Icon name="Trash2" className="size-4" /></Button>
            </li>
          ))}
          {data?.boards.length === 0 ? <li className="px-3 py-6 text-center text-sm text-muted-foreground">Досок пока нет. Создайте первую.</li> : null}
        </ul>
      </div>
    </div>
  );
}
