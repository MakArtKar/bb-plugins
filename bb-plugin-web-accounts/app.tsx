import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { definePluginApp, experimental_usePluginId as usePluginId, ThreadTitle, useRpc } from "@get-bb/plugin-sdk/app";
import RFB from "@novnc/novnc";
import { BrowserTab, OpenBrowserTab, TAB, useWindows } from "./browser-tab";
import { chord, CTRL_KEY, IS_MAC, macShortcut, type Press } from "./keys";
import type { contract, Profile } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const CTRL = 0xffe3;
// Chrome on the server renders at twice the pixels (SCALE in web-accounts.mjs), so the remote screen is twice the panel's size and drawn at half.
const SCALE = 2;
// The smallest screen agents' windows get, before SCALE (also in web-accounts.mjs): sites cut their content off in a narrower one.
const MIN_SCREEN = { width: 1280, height: 800 };

/** noVNC 1.7 internals this page adjusts; the package version is pinned. */
interface RfbInternals {
  _screenSize(): { w: number; h: number };
  _updateScale(): void;
  _fixScrollbars(): void;
  _display: { autoscale(width: number, height: number): void };
  _keyboard: { _sendKeyEvent(keysym: number, code: string, down: boolean): void };
}

/** Requests a remote screen SCALE times the panel, or more for a small panel, and fits it back into the panel. */
function renderAtScale(rfb: RFB) {
  const inner = rfb as unknown as RfbInternals;
  const panel = inner._screenSize.bind(rfb);
  inner._screenSize = () => {
    const { w, h } = panel(), grow = Math.max(1, MIN_SCREEN.width / w, MIN_SCREEN.height / h);
    // A tall screen for a narrow panel would only make the server draw more.
    return { w: Math.round(w * grow * SCALE), h: Math.round((grow > 1 ? Math.min(h * grow, MIN_SCREEN.height * 1.25) : h) * SCALE) };
  };
  inner._updateScale = () => { const size = panel(); inner._display.autoscale(size.w, size.h); inner._fixScrollbars(); };
}
const stateOf = ({ state, agents }: Profile) =>
  state === "closed" ? "закрыт" : state === "login" ? "открыт для входа" : agents > 1 ? `открыт агентами: ${agents}` : "открыт агентом";

/** Presses `key` with `mods` held in the remote browser. */
function press(rfb: RFB, { mods, key }: Press) {
  for (const mod of mods) rfb.sendKey(mod[0], mod[1], true);
  rfb.sendKey(key[0], key[1]);
  for (const mod of [...mods].reverse()) rfb.sendKey(mod[0], mod[1], false);
}

/** Presses Ctrl+<letter> in the remote browser. */
function ctrl(rfb: RFB, letter: string) {
  press(rfb, chord([CTRL_KEY], [letter.charCodeAt(0), `Key${letter.toUpperCase()}`]));
}

function useScreen() {
  const pluginId = usePluginId();
  const target = useRef<HTMLDivElement>(null);
  const catcher = useRef<HTMLTextAreaElement>(null);
  const screen = useRef<RFB | null>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "lost">("connecting");
  const [attempt, setAttempt] = useState(0);

  const [askText, setAskText] = useState(false);

  const focus = useCallback(() => screen.current?.focus(), []);
  const send = useCallback(async (text: string) => {
    setAskText(false);
    const rfb = screen.current;
    if (!rfb) return;
    rfb.focus();
    if (text === "") return;
    rfb.clipboardPasteFrom(text);
    // The remote side fetches the text after this notice, so let the notice arrive before the keys.
    await new Promise((resolve) => setTimeout(resolve, 150));
    ctrl(rfb, "v");
  }, []);

  useEffect(() => {
    const element = target.current;
    if (!element) return;
    setStatus("connecting");
    const url = new URL(`/api/v1/plugins/${pluginId}/http/screen`, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const rfb = new RFB(element, url.href);
    rfb.scaleViewport = true;
    rfb.resizeSession = true;
    rfb.background = "transparent";
    rfb.qualityLevel = 8;
    renderAtScale(rfb);
    screen.current = rfb;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let noPaste: ReturnType<typeof setTimeout> | undefined;
    rfb.addEventListener("connect", () => { setStatus("connected"); rfb.focus(); });
    rfb.addEventListener("disconnect", () => {
      setStatus("lost");
      retry = setTimeout(() => setAttempt((value) => value + 1), 3000);
    });
    // Browsers allow this only right after a user gesture; a refused copy changes nothing.
    rfb.addEventListener("clipboard", (event) => { void navigator.clipboard.writeText(event.detail.text).catch(() => undefined); });
    // Let the system paste into a hidden field: its paste event carries the text and needs no permission.
    const catchPaste = () => {
      const field = catcher.current;
      if (!field) return;
      field.value = "";
      field.focus();
      clearTimeout(noPaste);
      noPaste = setTimeout(() => { if (document.activeElement === field) setAskText(true); }, 600);
    };
    // Key releases always reach noVNC: it releases only the keys it pressed.
    const onKey = (event: KeyboardEvent) => {
      if (!IS_MAC) {
        if (event.type !== "keydown" || event.code !== "KeyV" || !event.ctrlKey) return;
        event.stopImmediatePropagation();
        if (event.repeat) return;
        // Release the Ctrl noVNC already forwarded; send() presses Ctrl+V once the text is there.
        for (const [keysym, code] of [[CTRL, "ControlLeft"], [0xffe4, "ControlRight"]] as const) rfb.sendKey(keysym, code, false);
        catchPaste();
        return;
      }
      // Cmd and Option never reach the server; the shortcuts they make are translated below.
      if (/^(Meta|Alt)/.test(event.code)) {
        if (event.type === "keydown") event.stopImmediatePropagation();
        return;
      }
      // With Cmd down noVNC taps every key, Shift too; hold Shift on the server until it is released, so Cmd+Shift+arrow selects.
      if (event.type === "keydown" && event.metaKey && /^Shift(Left|Right)$/.test(event.code)) {
        event.stopImmediatePropagation();
        (rfb as unknown as RfbInternals)._keyboard._sendKeyEvent(event.code === "ShiftLeft" ? 0xffe1 : 0xffe2, event.code, true);
        return;
      }
      if (event.type !== "keydown") return;
      const action = macShortcut(event);
      if (action === null) return;
      event.stopImmediatePropagation();
      if (action === "local") return;
      if (action === "paste") { if (!event.repeat) catchPaste(); return; }
      event.preventDefault();
      for (const step of action) press(rfb, step);
    };
    element.addEventListener("keydown", onKey, true);
    element.addEventListener("keyup", onKey, true);
    return () => {
      clearTimeout(retry);
      clearTimeout(noPaste);
      element.removeEventListener("keydown", onKey, true);
      element.removeEventListener("keyup", onKey, true);
      screen.current = null;
      rfb.disconnect();
    };
  }, [pluginId, attempt]);

  return { target, catcher, status, focus, send, askText, setAskText };
}

function AddProfile({ onAdd, onCancel }: { onAdd: (name: string, google: string | null) => Promise<void>; onCancel?: () => void }) {
  const [name, setName] = useState("");
  const [google, setGoogle] = useState("");
  const submit = (event: FormEvent) => { event.preventDefault(); void onAdd(name.trim(), google.trim() || null); };
  return (
    <form onSubmit={submit} className="space-y-2 rounded-lg border border-border p-3">
      <Input value={google} onChange={(event) => setGoogle(event.target.value)} type="email" placeholder="Google-почта" aria-label="Google-почта" />
      <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Название: personal, work" aria-label="Название профиля латиницей" required pattern="[a-z0-9][a-z0-9\-]{0,39}" title="Латинские строчные буквы, цифры и дефис" />
      <div className="flex gap-2">
        <Button type="submit" size="sm">Добавить и войти</Button>
        {onCancel && <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Отмена</Button>}
      </div>
    </form>
  );
}

function ProfileRow({ profile, busy, onShow, onLogin, onClose, onRemove, onMakeDefault }: { profile: Profile; busy: boolean; onShow: (agent: string) => void; onLogin: () => void; onClose: () => void; onRemove: () => void; onMakeDefault: () => void }) {
  const open = profile.state !== "closed";
  const [confirming, setConfirming] = useState(false);
  if (confirming) return (
    <li className="space-y-2 rounded-lg border border-destructive/50 p-3 text-sm">
      <p>Удалить профиль <b>{profile.name}</b>? Все входы в нём пропадут, а агенты больше не смогут им пользоваться.</p>
      <div className="flex gap-2">
        <Button size="sm" variant="destructive" disabled={busy} onClick={onRemove}>{busy ? "Удаляю…" : "Удалить"}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Отмена</Button>
      </div>
    </li>
  );
  return (
    <li className="rounded-lg border border-border p-3 text-sm">
      <div className="flex items-center gap-2">
        <span className={cn("size-2 shrink-0 rounded-full", open ? "bg-primary" : "bg-muted-foreground/40")} />
        <span className="min-w-0 flex-1 truncate font-medium">{profile.name}</span>
        <Button size="icon" variant="ghost" className={cn("size-8 shrink-0", profile.default ? "text-amber-500 hover:text-amber-500" : "text-muted-foreground")}
          disabled={busy || profile.default} aria-pressed={profile.default}
          aria-label={profile.default ? `${profile.name}: основной профиль агентов` : `Сделать ${profile.name} основным профилем агентов`}
          onClick={onMakeDefault}>
          <Icon name="Star" className={cn("size-4", profile.default && "fill-current")} />
        </Button>
        <Button size="sm" variant={open ? "default" : "outline"} disabled={busy} onClick={open ? onClose : onLogin}>
          {busy ? "Секунду…" : profile.state === "login" ? "Готово" : open ? "Закрыть" : "Открыть"}
        </Button>
        <Button size="icon" variant="ghost" className="size-8 shrink-0 text-muted-foreground hover:text-destructive" disabled={busy}
          aria-label={`Удалить профиль ${profile.name}`} onClick={() => setConfirming(true)}>
          <Icon name="Trash2" className="size-4" />
        </Button>
      </div>
      <p className="mt-1 truncate text-xs text-muted-foreground">{[profile.default && "основной", profile.google, stateOf(profile)].filter(Boolean).join(" · ")}</p>
      {profile.windows.length > 0 && (
        <ul className="mt-2 space-y-0.5" aria-label={`Окна агентов в ${profile.name}`}>
          {profile.windows.map(({ agent, thread }) => (
            <li key={agent}>
              <button type="button" disabled={busy} onClick={() => onShow(agent)} title="Показать это окно"
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <Icon name="AppWindow" className="size-3.5 shrink-0 text-muted-foreground" />
                {/* ThreadTitle renders nothing for a thread the sidebar does not list, such as an archived one. */}
                <span className="peer min-w-0 flex-1 truncate empty:hidden">{thread ? <ThreadTitle threadId={thread} /> : "Терминал"}</span>
                <span className="hidden min-w-0 flex-1 truncate text-muted-foreground peer-empty:block">Тред не в списке</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {profile.sites.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">{profile.sites.map((site) => site.label ? `${site.domain} (${site.label})` : site.domain).join(", ")}</p>
      )}
    </li>
  );
}

function AccountsPage() {
  const rpc = useRpc<typeof contract>();
  const { target, catcher, status, focus, send, askText, setAskText } = useScreen();
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => setProfiles(await rpc.call("profiles")), [rpc]);
  // Agents open and close profiles outside this page, so the list is re-read while it is visible.
  useEffect(() => {
    const tick = () => { if (!document.hidden) refresh().catch((cause: unknown) => setError(String(cause instanceof Error ? cause.message : cause))); };
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const act = async (name: string, work: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    await refresh().catch(() => undefined);
    setBusy(null);
  };
  const add = (name: string, google: string | null) => act(name, async () => {
    await rpc.call("add", { profile: name, google });
    setAdding(false);
    await rpc.call("login", { profile: name });
    focus();
  });

  const anyOpen = profiles?.some((profile) => profile.state !== "closed") ?? false;
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col md:flex-row">
      <aside className="max-h-[40%] shrink-0 space-y-3 overflow-y-auto border-b border-border p-4 md:max-h-none md:w-72 md:border-b-0 md:border-r">
        {profiles !== null && profiles.length > 0 && <ul className="space-y-2">
          {profiles.map((profile) => (
            <ProfileRow key={profile.name} profile={profile} busy={busy === profile.name}
              onShow={(agent) => void act(profile.name, async () => { await rpc.call("show", { profile: profile.name, agent }); focus(); })}
              onLogin={() => void act(profile.name, async () => { await rpc.call("login", { profile: profile.name }); focus(); })}
              onClose={() => void act(profile.name, () => rpc.call("close", { profile: profile.name }))}
              onRemove={() => void act(profile.name, () => rpc.call("remove", { profile: profile.name }))}
              onMakeDefault={() => void act(profile.name, () => rpc.call("setDefault", { profile: profile.name }))} />
          ))}
        </ul>}
        {profiles !== null && profiles.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {profiles.some((item) => item.default) ? "Агенты работают в профиле со звёздочкой, в остальных — только если вы попросите." : "Отметьте звёздочкой профиль, в котором агенты работают по умолчанию."}
          </p>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {profiles !== null && (adding || profiles.length === 0
          ? <AddProfile onAdd={add} onCancel={profiles.length > 0 ? () => setAdding(false) : undefined} />
          : <Button size="sm" variant="ghost" onClick={() => setAdding(true)}><Icon name="Plus" className="size-4" />Добавить аккаунт</Button>)}
      </aside>
      <section className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div ref={target} className="min-h-0 flex-1 overflow-hidden" aria-label="Экран браузера на сервере" />
        <textarea ref={catcher} tabIndex={-1} aria-hidden className="pointer-events-none absolute left-0 top-0 size-px opacity-0"
          onPaste={(event) => { event.preventDefault(); void send(event.clipboardData.getData("text/plain")); }} />
        {(status !== "connected" || !anyOpen) && (
          <div className="absolute inset-0 flex items-center justify-center bg-background p-6 text-center text-sm text-muted-foreground" role="status">
            {status === "connecting" ? "Подключаюсь к экрану…" : status === "lost" ? "Связь с экраном прервалась, подключаюсь снова…"
              : profiles?.length === 0 ? "Добавьте Google-аккаунт, и здесь откроется браузер для входа." : "Браузер закрыт. Откройте профиль слева."}
          </div>
        )}
        {status === "connected" && anyOpen && (
          <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
            {askText ? (
              <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={(event) => { event.preventDefault(); void send(String(new FormData(event.currentTarget).get("text") ?? "")); }}>
                <Input name="text" type="password" autoFocus autoComplete="off" className="h-8" placeholder="Вставьте текст сюда, он попадёт в браузер" aria-label="Текст для браузера"
                  onPaste={(event) => { event.preventDefault(); void send(event.clipboardData.getData("text/plain")); }}
                  onKeyDown={(event) => { if (event.key === "Escape") { setAskText(false); focus(); } }} />
                <Button type="submit" size="sm">Отправить</Button>
              </form>
            ) : (
              <span className="min-w-0 flex-1 truncate">Браузер работает на сервере. Вставка — {IS_MAC ? "⌘V" : "Ctrl+V"}. После входа нажмите «Готово».</span>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "accounts", title: "Аккаунты", icon: "Globe", path: "accounts", component: AccountsPage });
  app.slots.experimental_tab({ ...TAB, title: "Браузер", icon: "Globe", layout: "flush", component: BrowserTab, useVisible: ({ threadId }) => useWindows(threadId).length > 0 });
  app.slots.experimental_threadHeaderRow({ id: "open-browser-tab", component: OpenBrowserTab });
});
