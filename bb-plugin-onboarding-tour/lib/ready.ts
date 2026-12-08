// When the tour may start by itself: the main app is on screen (not a
// sign-in or "waiting for approval" screen), no dialog is open, and the tab
// is visible. Polls once a second; gives up after `timeoutMs`.

/** Markers of screens that must not be covered by the tour. */
export const BLOCKING_SCREENS = [
  "[data-person-approval-pending]",
  "[data-approval-waiting]",
  "[data-access-waiting]",
  "[data-sign-in-screen]",
  "[data-onboarding-flow]",
];

function shownDialog(doc: Document): boolean {
  for (const dialog of doc.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
    if (dialog.closest("[data-bb-onboarding-tour]") || dialog.closest("[inert]")) continue;
    const rect = dialog.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
  }
  return false;
}

export function appReady(doc: Document): boolean {
  if (doc.visibilityState === "hidden") return false;
  if (!doc.querySelector("[data-app-shell]")) return false;
  if (!doc.querySelector('[data-sidebar="sidebar"], [data-promptbox-shell]')) return false;
  if (BLOCKING_SCREENS.some((selector) => doc.querySelector(selector))) return false;
  if (/\/(sign-in|login|approval|waiting)(\/|$)/.test(doc.location?.pathname ?? "")) return false;
  return !shownDialog(doc);
}

export function waitForAppReady(
  doc: Document,
  options: { signal?: AbortSignal; timeoutMs?: number; intervalMs?: number; settleMs?: number } = {},
): Promise<boolean> {
  const timeout = options.timeoutMs ?? 10 * 60_000;
  const interval = options.intervalMs ?? 1000;
  const settle = options.settleMs ?? 1500;
  const deadline = Date.now() + timeout;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let readySince: number | null = null;
    const end = (value: boolean) => {
      if (timer !== null) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => end(false);
    const check = () => {
      timer = null;
      if (options.signal?.aborted) return end(false);
      const now = Date.now();
      if (appReady(doc)) {
        // Ready for a moment in a row: the first paint has settled.
        readySince ??= now;
        if (now - readySince >= settle) return end(true);
      } else readySince = null;
      if (now >= deadline) return end(false);
      timer = setTimeout(check, Math.min(interval, settle));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    check();
  });
}
