import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { definePluginApp, experimental_usePluginId as usePluginId, useRpc } from "@get-bb/plugin-sdk/app";
import RFB from "@novnc/novnc";
import type { contract, Profile } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const CTRL = 0xffe3;
// Chrome on the server renders at twice the pixels (SCALE in web-accounts.mjs), so the remote screen is twice the panel's size and drawn at half.
const SCALE = 2;

/** noVNC 1.7 internals this page adjusts; the package version is pinned. */
interface RfbInternals {
  _screenSize(): { w: number; h: number };
  _updateScale(): void;
  _fixScrollbars(): void;
  _display: { autoscale(width: number, height: number): void };
}

/** Requests a remote screen SCALE times the panel and fits it back into the panel. */
function renderAtScale(rfb: RFB) {
  const inner = rfb as unknown as RfbInternals;
  const panel = inner._screenSize.bind(rfb);
  inner._screenSize = () => { const size = panel(); return { w: Math.round(size.w * SCALE), h: Math.round(size.h * SCALE) }; };
  inner._updateScale = () => { const size = panel(); inner._display.autoscale(size.w, size.h); inner._fixScrollbars(); };
}
const MAC_SHORTCUTS = new Set(["a", "c", "x", "z"]);
const STATE = { closed: "закрыт", login: "открыт для входа", agent: "открыт агентом" } as const;

/** Presses Ctrl+<letter> in the remote browser. */
function ctrl(rfb: RFB, letter: string) {
  const key = letter.charCodeAt(0), code = `Key${letter.toUpperCase()}`;
  rfb.sendKey(CTRL, "ControlLeft", true);
  rfb.sendKey(key, code);
  rfb.sendKey(CTRL, "ControlLeft", false);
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
  // Reading the clipboard from a button needs a permission that the bb app and some browsers refuse; then the user pastes into a field.
  const pasteFromButton = useCallback(() => { navigator.clipboard.readText().then(send, () => setAskText(true)); }, [send]);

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
    const onKey = (event: KeyboardEvent) => {
      const key = event.code.replace(/^Key/, "").toLowerCase();
      const isPaste = key === "v" && (event.metaKey || event.ctrlKey);
      if (!isPaste && !(event.metaKey && MAC_SHORTCUTS.has(key))) return;
      event.stopImmediatePropagation();
      if (!isPaste) event.preventDefault();
      if (event.type !== "keydown" || event.repeat) return;
      // Release the modifier noVNC already forwarded, so the remote side sees only Ctrl+<letter>.
      for (const [keysym, code] of [[0xffeb, "MetaLeft"], [0xffec, "MetaRight"], [CTRL, "ControlLeft"], [0xffe4, "ControlRight"]] as const) rfb.sendKey(keysym, code, false);
      if (!isPaste) { ctrl(rfb, key); return; }
      // Let the system paste into a hidden field: its paste event carries the text and needs no permission.
      const field = catcher.current;
      if (!field) return;
      field.value = "";
      field.focus();
      clearTimeout(noPaste);
      noPaste = setTimeout(() => { if (document.activeElement === field) setAskText(true); }, 600);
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

  return { target, catcher, status, focus, send, pasteFromButton, askText, setAskText };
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

function ProfileRow({ profile, busy, onLogin, onClose, onRemove, onMakeDefault }: { profile: Profile; busy: boolean; onLogin: () => void; onClose: () => void; onRemove: () => void; onMakeDefault: () => void }) {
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
      <p className="mt-1 truncate text-xs text-muted-foreground">{[profile.default && "основной", profile.google, STATE[profile.state]].filter(Boolean).join(" · ")}</p>
      {profile.sites.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">{profile.sites.map((site) => site.label ? `${site.domain} (${site.label})` : site.domain).join(", ")}</p>
      )}
    </li>
  );
}

function AccountsPage() {
  const rpc = useRpc<typeof contract>();
  const { target, catcher, status, focus, send, pasteFromButton, askText, setAskText } = useScreen();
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
            ) : <>
              <span className="min-w-0 flex-1 truncate">Браузер работает на сервере. После входа нажмите «Готово».</span>
              <Button size="sm" variant="ghost" onClick={pasteFromButton}><Icon name="Copy" className="size-4" />Вставить из буфера</Button>
            </>}
          </div>
        )}
      </section>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "accounts", title: "Аккаунты", icon: "Globe", path: "accounts", component: AccountsPage });
});
