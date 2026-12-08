// bb-plugin-onboarding-tour — a two-minute guided tour of bb.
//
// An app-wide overlay hosts the tour. While it is closed the host renders
// nothing and subscribes only to a store that does not change, so the app
// does not re-render because of it. A sidebar footer button (next to the
// account item) replays the tour; on each person's first visit it starts by
// itself once.
import { useEffect, useState, useSyncExternalStore } from "react";
import { definePluginApp, experimental_usePluginId, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { Tour } from "@/components/Tour";
import { waitForAppReady } from "@/lib/ready";
import { browserEnv, detectLanguage } from "@/lib/language";
import { decideAutoStart, markSeen, type SeenRpc, type SeenStorage } from "@/lib/seen";
import { TOUR_BUTTON_ACTION_ID } from "@/lib/steps";
import { tourStore } from "@/lib/store";
import "./app.css";

function localStore(): SeenStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Decided once per page load: whether this person gets the tour by itself. */
let autoStartChecked = false;

function AutoStart({ onDone }: { onDone(): void }) {
  const rpc = useRpc<typeof rpcContract>();
  useEffect(() => {
    const controller = new AbortController();
    const seenRpc: SeenRpc = {
      state: () => rpc.call("state", null),
      markSeen: () => rpc.call("mark_seen", null),
    };
    void (async () => {
      const decision = await decideAutoStart(seenRpc, localStore());
      if (controller.signal.aborted) return;
      if (!decision.start) return onDone();
      const ready = await waitForAppReady(document, { signal: controller.signal });
      if (controller.signal.aborted) return;
      // Ask again: the person may have been approved, or seen it in another tab, meanwhile.
      const fresh = ready ? await decideAutoStart(seenRpc, localStore()) : null;
      if (controller.signal.aborted) return;
      // Unmounts this component, which aborts the controller: do it last.
      onDone();
      if (!fresh?.start) return;
      // Remember it at the start: a tour closed half-way does not start again.
      void markSeen(seenRpc, localStore(), fresh.personId);
      tourStore.start("auto");
    })();
    return () => controller.abort();
  }, [rpc, onDone]);
  return null;
}

function TourHost() {
  const state = useSyncExternalStore(tourStore.subscribe, tourStore.getState, tourStore.getState);
  const pluginId = experimental_usePluginId();
  const [checking, setChecking] = useState(() => !autoStartChecked);
  const done = useState(() => () => {
    autoStartChecked = true;
    setChecking(false);
  })[0];
  return (
    <>
      {checking ? <AutoStart onDone={done} /> : null}
      {state.open ? <Tour key={state.run} pluginId={pluginId} onClose={tourStore.close} /> : null}
    </>
  );
}

const CAP_ICON = "bb-onboarding-tour-cap";

function CapIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2.5 9 12 4.5 21.5 9 12 13.5 2.5 9Z" />
      <path d="M6.5 11v4.2c0 1.6 2.5 3.3 5.5 3.3s5.5-1.7 5.5-3.3V11" />
      <path d="M21.5 9v5.5" />
    </svg>
  );
}

export default definePluginApp((app) => {
  const lang = detectLanguage(browserEnv());
  app.experimental_icons.register({ name: CAP_ICON, component: CapIcon });
  app.slots.experimental_appOverlay({ id: "onboarding-tour", component: TourHost });
  app.slots.sidebarFooterAction({
    id: TOUR_BUTTON_ACTION_ID,
    title: lang === "ru" ? "Обучение" : "Onboarding tour",
    icon: CAP_ICON,
    run: () => tourStore.start("button"),
  });
});
