// The tour itself: a spotlight over the real app, a caption bubble next to
// the highlighted element, and a fake cursor that clicks and types.
//
// Mounted only while the tour is open. Positions follow the target with one
// requestAnimationFrame loop that writes styles on the tour's own nodes, so
// neither React nor the app re-render while the spotlight follows a target.
import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBbContext, useBbNavigate, useComposer, type ExperimentalSettingsTarget, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { Mock, GraduationCap } from "@/components/mocks";
import { clickPoint, FakeCursor, pointAt } from "@/lib/cursor";
import { useCurrentPerson, usePeople } from "@/lib/fork-sdk";
import { browserEnv, detectLanguage, saveLanguageOverride } from "@/lib/language";
import { approach, closedHole, dimPath, sameHole, type Hole } from "@/lib/hole";
import { readInsets } from "@/lib/insets";
import { placeBubble, roomAround, scrollPlan, settleScroll, spotlightRect, type BubblePlacement } from "@/lib/placement";
import { buildSteps, SAMPLE_TASK, SELECTORS, selectSteps, type Lang, type StepDef, type StepRoute } from "@/lib/steps";
import { candidatesFor, isCompactViewport, TOUR_ATTRIBUTE, targetRect, waitForTarget, type Rect, type ResolvedTarget } from "@/lib/targets";
import { humanDelay, startTyping, type DraftSnapshot, type DraftWriter, type TypingSession } from "@/lib/typing";

const UI = {
  next: { ru: "Далее", en: "Next" },
  back: { ru: "Назад", en: "Back" },
  skip: { ru: "Пропустить", en: "Skip" },
  done: { ru: "Готово", en: "Done" },
  close: { ru: "Закрыть обучение", en: "Close the tour" },
  label: { ru: "Обучение", en: "Tour" },
  language: { ru: "Язык обучения", en: "Tour language" },
  keys: { ru: "← → листать, Esc закрыть", en: "← → to move, Esc to close" },
} as const;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

function usePrefersReducedMotion(): boolean {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const list = matchMedia(query);
    const onChange = () => setReduced(list.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

/** Holds the current route's composer handle; a failure only disables real typing. */
class ComposerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function ComposerBridge({ handleRef }: { handleRef: { current: PluginComposerApi | null } }) {
  const composer = useComposer();
  useLayoutEffect(() => {
    handleRef.current = composer;
    return () => {
      if (handleRef.current === composer) handleRef.current = null;
    };
  }, [composer, handleRef]);
  return null;
}

/** bb's composer handle as the typist's writer. Reads go through `replace`'s updater, which sees the latest draft. */
function draftWriter(composer: PluginComposerApi): DraftWriter {
  return {
    read() {
      let snapshot: DraftSnapshot | null = null;
      composer.replace((current) => {
        snapshot = {
          text: current.text,
          mentions: current.mentions,
          isEmpty: current.text.trim() === "" && current.mentions.length === 0 && current.attachments.length === 0,
        };
        return current;
      });
      if (snapshot === null) throw new Error("composer unavailable");
      return snapshot;
    },
    write(text) {
      composer.replace({ text, mentions: [] });
    },
    restore(snapshot) {
      composer.replace({ text: snapshot.text, mentions: snapshot.mentions as never });
    },
  };
}

function naturalBubbleSize(bubble: HTMLElement): { width: number; height: number } {
  const content = bubble.querySelector<HTMLElement>('[data-bbt="content"]');
  const extra = content ? content.scrollHeight - content.clientHeight : 0;
  return { width: bubble.offsetWidth, height: bubble.offsetHeight + Math.max(0, extra) };
}

const MIN_CONTENT_HEIGHT = 48;

function minBubbleHeight(bubble: HTMLElement): number {
  const content = bubble.querySelector<HTMLElement>('[data-bbt="content"]');
  return bubble.offsetHeight - (content?.clientHeight ?? 0) + MIN_CONTENT_HEIGHT;
}

function onComposePage(): boolean {
  return document.querySelector("[data-new-thread-footer], #root-compose-prompt") !== null;
}

function onSettingsPage(): boolean {
  return location.pathname.startsWith("/settings");
}

function peopleShownInDom(): boolean {
  return document.querySelector('[data-footer-item="builtin:account"], [data-sidebar-thread-creator], [data-thread-access-picker], [data-message-author]') !== null;
}

interface TourProps {
  pluginId: string;
  onClose(): void;
}

export function Tour({ pluginId, onClose }: TourProps) {
  const navigate = useBbNavigate();
  const context = useBbContext();
  const people = usePeople();
  const me = useCurrentPerson();
  const reducedMotion = usePrefersReducedMotion();
  const [lang, setLang] = useState<Lang>(() => detectLanguage(browserEnv()));
  const [steps] = useState<StepDef[]>(() =>
    selectSteps(buildSteps(pluginId), {
      showPeople: people.status === "ready" ? people.showPeople : peopleShownInDom(),
      hasLanguageButton: document.querySelector(SELECTORS.languageButton) !== null,
    }),
  );
  const [index, setIndex] = useState(0);
  const [found, setFound] = useState<boolean | null>(null);
  const [foundSelector, setFoundSelector] = useState<string | null>(null);
  const [typeHere, setTypeHere] = useState(false);
  const [compact, setCompact] = useState(() => isCompactViewport(window.innerWidth));
  const step = steps[index]!;
  const last = index === steps.length - 1;

  const startRef = useRef({ threadId: context.threadId, navigated: false });
  const targetRef = useRef<ResolvedTarget | null>(null);
  const preferRef = useRef<StepDef["prefer"]>(undefined);
  preferRef.current = step.prefer;
  const composerRef = useRef<PluginComposerApi | null>(null);
  const typingRef = useRef<TypingSession | null>(null);
  const cursorRef = useRef<FakeCursor | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const spotRef = useRef<HTMLDivElement | null>(null);
  const dimRef = useRef<SVGSVGElement | null>(null);
  const dimPathRef = useRef<SVGPathElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const arrowRef = useRef<HTMLDivElement | null>(null);
  const cursorElRef = useRef<HTMLDivElement | null>(null);
  const rippleRef = useRef<HTMLDivElement | null>(null);
  const insetsRef = useRef<HTMLDivElement | null>(null);
  const nextRef = useRef<HTMLButtonElement | null>(null);
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const contextRef = useRef(context);
  contextRef.current = context;

  const go = useCallback(
    (delta: 1 | -1) => {
      setIndex((current) => Math.min(steps.length - 1, Math.max(0, current + delta)));
    },
    [steps.length],
  );

  const finish = useCallback(() => onClose(), [onClose]);

  // Draw the tour in the browser's top layer when it can: above every app
  // layer, whatever its z-index or compositing (a phone's scrolling lists
  // otherwise could paint over the dimmed layer). Older browsers use z-index.
  useLayoutEffect(() => {
    const root = rootRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!root || typeof root.showPopover !== "function") return;
    try {
      root.setAttribute("popover", "manual");
      root.showPopover();
    } catch {
      root.removeAttribute("popover");
      return;
    }
    return () => {
      try {
        root.hidePopover?.();
      } catch {
        // Already gone with its node.
      }
    };
  }, []);

  // The fake cursor lives as long as the tour.
  useLayoutEffect(() => {
    const element = cursorElRef.current;
    const ripple = rippleRef.current;
    if (!element || !ripple) return;
    const cursor = new FakeCursor(element, ripple, {
      reducedMotion,
      start: { x: window.innerWidth * 0.62, y: window.innerHeight * 0.72 },
    });
    cursorRef.current = cursor;
    return () => {
      cursor.dispose();
      if (cursorRef.current === cursor) cursorRef.current = null;
    };
  }, [reducedMotion]);

  // Leave the person where they were, put focus back, and clean up typing.
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const start = startRef.current;
    const onPageHide = () => typingRef.current?.cleanup();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      typingRef.current?.cleanup();
      typingRef.current = null;
      if (start.navigated) {
        const nav = navigateRef.current;
        const here = contextRef.current;
        if (start.threadId && here.threadId !== start.threadId) nav.toThread(start.threadId);
        else if (!start.threadId && onSettingsPage()) nav.toCompose();
      }
      if (previousFocus?.isConnected && typeof previousFocus.focus === "function") {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  const ensureRoute = useCallback((route: StepRoute) => {
    const nav = navigateRef.current;
    const start = startRef.current;
    const here = contextRef.current;
    if (route === "app" && onSettingsPage()) {
      start.navigated = true;
      nav.toCompose();
    } else if (route === "compose" && !onComposePage()) {
      start.navigated = true;
      nav.toCompose();
    } else if (route === "people" && !location.pathname.startsWith("/settings/people")) {
      start.navigated = true;
      nav.experimental_toSettings({ section: "people" } as unknown as ExperimentalSettingsTarget);
    } else if (route === "back") {
      if (start.threadId && here.threadId !== start.threadId) nav.toThread(start.threadId);
      else if (!start.threadId && onSettingsPage()) nav.toCompose();
    }
  }, []);

  // Enter a step: open its page, find its target, then play the cursor.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    targetRef.current = null;
    setFound(null);
    setFoundSelector(null);
    setTypeHere(false);
    const cursor = cursorRef.current;

    void (async () => {
      ensureRoute(step.route);
      const isCompact = isCompactViewport(window.innerWidth);
      const candidates = candidatesFor(step, isCompact);
      const target = await waitForTarget(candidates, document, { timeoutMs: candidates.length ? 2600 : 0, signal });
      if (signal.aborted) return;
      if (target) {
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        const bubble = bubbleRef.current;
        const insets = readInsets(insetsRef.current, window);
        const bubbleHeight = bubble ? naturalBubbleSize(bubble).height : 0;
        const minHeight = bubble ? minBubbleHeight(bubble) : undefined;
        settleScroll({
          measure: () => {
            const rect = targetRect(target, viewport) ?? target.element.getBoundingClientRect();
            return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          },
          plan: (rect) => scrollPlan({ target: rect, bubbleHeight, minHeight, viewport, compact: isCompact, insets }),
          room: (rect) => {
            const room = roomAround(rect, viewport, insets, 14, 12);
            return Math.max(room.above, room.below);
          },
          scroll: (block) =>
            target.element.scrollIntoView({ block, inline: "nearest", behavior: block === "center" && !reducedMotion ? "smooth" : "auto" }),
        });
      }
      targetRef.current = target;
      setFound(target !== null);
      setFoundSelector(target?.selector ?? null);
      if (!cursor) return;
      if (!target || step.cursor === "none") {
        cursor.hide();
        return;
      }
      await sleep(reducedMotion ? 0 : 380, signal);
      if (signal.aborted) return;
      const box = targetRect(target, { width: window.innerWidth, height: window.innerHeight });
      if (!box) return;
      let point = step.cursor === "point" ? pointAt(box) : clickPoint(box);
      if (step.cursor === "type") {
        const editor = target.element.querySelector(".ProseMirror, [contenteditable='true']");
        const editorBox = editor?.getBoundingClientRect();
        if (editorBox && editorBox.width > 0) point = { x: editorBox.left + 24, y: editorBox.top + Math.min(editorBox.height / 2, 14) };
      }
      cursor.show();
      if (!(await cursor.moveTo(point))) return;
      if (step.cursor === "point") return;
      if (!(await cursor.click())) return;
      if (signal.aborted) return;
      if (step.cursor === "click-compose") {
        await sleep(reducedMotion ? 0 : 250, signal);
        if (signal.aborted) return;
        if (!onComposePage()) {
          startRef.current.navigated = true;
          navigateRef.current.toCompose();
        }
        return;
      }
      if (step.cursor !== "type") return;

      const composer = composerRef.current;
      if (!composer || (composer.scope.kind !== "new-thread" && composer.scope.kind !== "thread")) {
        setTypeHere(true);
        return;
      }
      // Like a person who starts typing, move the pointer off the text.
      void cursor.moveTo({ x: point.x + 6, y: point.y + 46 }, 420);
      const session = startTyping(draftWriter(composer), SAMPLE_TASK[lang], {
        delay: (i, char) => (reducedMotion ? 0 : humanDelay(i, char, SAMPLE_TASK[lang][i - 1])),
      });
      typingRef.current = session;
      const result = await session.done;
      if (signal.aborted) return;
      if (result === "skipped-draft" || result === "failed") {
        setTypeHere(true);
        return;
      }
      // Rest the pointer on the send button: this is where it would go.
      const send = document.querySelector('[data-app-composer-role="primary"] [data-promptbox-submit-action]');
      const sendBox = send?.getBoundingClientRect();
      if (sendBox && sendBox.width > 0) await cursor.moveTo({ x: sendBox.left + sendBox.width / 2, y: sendBox.top + sendBox.height / 2 }, 500);
    })();

    return () => {
      controller.abort();
      cursor?.stop();
      typingRef.current?.cleanup();
      typingRef.current = null;
    };
    // `lang` is read when typing starts; switching it mid-step does not restart the step.
  }, [index, step, ensureRoute, reducedMotion]);

  // Follow the target: one frame loop that only writes the tour's own styles.
  useLayoutEffect(() => {
    let frame = 0;
    let lastBubble = "";
    let lastContent: Element | null = null;
    let lastTime = 0;
    let hole: Hole | null = null;
    let lastViewport = { width: 0, height: 0 };
    let radiusFor: Element | null = null;
    let radius = 0;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      // Read everything first, then write, so a frame lays out at most once.
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const isCompact = isCompactViewport(viewport.width);
      const target = targetRef.current;
      const box: Rect | null = target ? targetRect(target, viewport) : null;
      if (target && target.element !== radiusFor) {
        radiusFor = target.element;
        radius = parseFloat(getComputedStyle(target.element).borderTopLeftRadius) || 0;
      }
      const bubble = bubbleRef.current;
      const size = bubble ? naturalBubbleSize(bubble) : null;
      const minHeight = bubble ? minBubbleHeight(bubble) : undefined;
      const chrome = minHeight === undefined ? 0 : minHeight - MIN_CONTENT_HEIGHT;
      const insets = readInsets(insetsRef.current, window);

      if (isCompact !== compact) setCompact(isCompact);
      const now = performance.now();
      const dt = lastTime === 0 ? 16 : Math.min(64, now - lastTime);
      lastTime = now;
      const goal: Hole = box
        ? { ...spotlightRect(box, viewport, box.height > 200 ? 4 : 6), radius: Math.min(18, Math.max(10, radius + 5)) }
        : closedHole(viewport);
      const next = reducedMotion || hole === null ? goal : approach(hole, goal, dt);
      const resized = viewport.width !== lastViewport.width || viewport.height !== lastViewport.height;
      if (hole === null || resized || !sameHole(next, hole)) {
        hole = next;
        lastViewport = viewport;
        const dim = dimRef.current;
        const path = dimPathRef.current;
        if (dim && path) {
          dim.setAttribute("viewBox", `0 0 ${viewport.width} ${viewport.height}`);
          path.setAttribute("d", dimPath(viewport, hole));
        }
        const spot = spotRef.current;
        if (spot) {
          spot.dataset.empty = box ? "false" : "true";
          spot.style.transform = `translate3d(${hole.x.toFixed(1)}px, ${hole.y.toFixed(1)}px, 0)`;
          spot.style.width = `${hole.width.toFixed(1)}px`;
          spot.style.height = `${hole.height.toFixed(1)}px`;
          spot.style.borderRadius = `${hole.radius.toFixed(1)}px`;
        }
      }
      if (bubble && size) {
        const placement: BubblePlacement = placeBubble({ target: box, bubble: size, viewport, compact: isCompact, insets, minHeight, prefer: preferRef.current });
        const contentMax = placement.maxHeight === null ? null : Math.max(MIN_CONTENT_HEIGHT, Math.floor(placement.maxHeight - chrome));
        const key = `${Math.round(placement.x)},${Math.round(placement.y)},${placement.side},${Math.round(placement.arrow ?? -1)},${contentMax ?? -1}`;
        if (key !== lastBubble || bubble.querySelector('[data-bbt="content"]') !== lastContent) {
          lastBubble = key;
          bubble.dataset.side = placement.side;
          bubble.dataset.layout = isCompact ? "phone" : placement.maxHeight === null ? "float" : "stacked";
          const content = bubble.querySelector<HTMLElement>('[data-bbt="content"]');
          lastContent = content;
          if (content) content.style.maxHeight = contentMax === null ? "" : `${contentMax}px`;
          bubble.style.transform = `translate3d(${Math.round(placement.x)}px, ${Math.round(placement.y)}px, 0)`;
          const arrow = arrowRef.current;
          if (arrow) {
            arrow.dataset.side = placement.side;
            if (placement.arrow === null) arrow.style.display = "none";
            else {
              arrow.style.display = "";
              const vertical = placement.side === "top" || placement.side === "bottom";
              arrow.style.left = vertical ? `${placement.arrow}px` : "";
              arrow.style.top = vertical ? "" : `${placement.arrow}px`;
            }
          }
          if (bubble.dataset.ready !== "true") requestAnimationFrame(() => (bubble.dataset.ready = "true"));
        }
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [compact, reducedMotion]);

  // Keyboard: ← → move, Esc closes. Focus stays inside the bubble.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish();
      } else if (event.key === "ArrowRight" && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        event.stopPropagation();
        if (last) finish();
        else go(1);
      } else if (event.key === "ArrowLeft" && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        event.stopPropagation();
        go(-1);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const bubble = bubbleRef.current;
      if (bubble && event.target instanceof Node && !bubble.contains(event.target)) nextRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [finish, go, last]);

  useEffect(() => {
    nextRef.current?.focus({ preventScroll: true });
  }, [index]);

  const switchLang = (next: Lang) => {
    setLang(next);
    saveLanguageOverride(next);
  };

  const body = (compact && step.compactBody ? step.compactBody : step.body)[lang];
  const titleId = `bbt-title-${index}`;

  return createPortal(
    <div ref={rootRef} {...{ [TOUR_ATTRIBUTE]: "" }} data-bbt="root" translate="no" data-bb-russian-skip="" data-reduced-motion={reducedMotion ? "true" : "false"}>
      <ComposerBoundary>
        <ComposerBridge handleRef={composerRef} />
      </ComposerBoundary>
      <div data-bbt="blocker" aria-hidden onPointerDown={(event) => event.preventDefault()} />
      <svg data-bbt="dim" ref={dimRef} aria-hidden preserveAspectRatio="none">
        <path ref={dimPathRef} fillRule="evenodd" />
      </svg>
      <div data-bbt="spot" ref={spotRef} data-empty="true" aria-hidden />
      <div data-bbt="ripple" ref={rippleRef} aria-hidden />
      <div data-bbt="insets" ref={insetsRef} aria-hidden />
      <div data-bbt="cursor" ref={cursorElRef} data-visible="false" aria-hidden>
        <div data-bbt="cursor-shape">
          <svg width="22" height="24" viewBox="0 0 22 24" aria-hidden>
            <path d="M2 1.5 2 19.5 7 15 10.4 22.4 13.6 21 10.3 13.8 17 13.6Z" fill="#111" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
          </svg>
        </div>
      </div>
      <div
        data-bbt="bubble"
        ref={bubbleRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={`${titleId}-body`}
        data-ready="false"
      >
        <div data-bbt="arrow" ref={arrowRef} aria-hidden />
        <div data-bbt="head">
          <span data-bbt="badge">
            <GraduationCap size={13} />
            {UI.label[lang]}
            <span data-bbt="count">
              {index + 1} / {steps.length}
            </span>
          </span>
          <span data-bbt="head-actions">
            <span data-bbt="lang" role="group" aria-label={UI.language[lang]}>
              {(["ru", "en"] as const).map((option) => (
                <button key={option} type="button" data-bbt="lang-button" aria-pressed={lang === option} onClick={() => switchLang(option)}>
                  {option.toUpperCase()}
                </button>
              ))}
            </span>
            <button type="button" data-bbt="close" aria-label={UI.close[lang]} title={UI.close[lang]} onClick={finish}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </span>
        </div>
        <div data-bbt="content" key={`${step.id}-${lang}`} aria-live="polite">
          <h2 data-bbt="title" id={titleId}>
            {step.title[lang]}
          </h2>
          <p data-bbt="body" id={`${titleId}-body`}>
            {body}
          </p>
          {found === false && step.missing && !compact ? <p data-bbt="missing">{step.missing[lang]}</p> : null}
          {foundSelector && step.notes?.[foundSelector] ? <p data-bbt="missing">{step.notes[foundSelector]![lang]}</p> : null}
          {step.mock ? (
            <Mock id={step.mock} lang={lang} compact={compact} reducedMotion={reducedMotion} me={me} typeHere={typeHere} />
          ) : null}
        </div>
        <div data-bbt="progress" aria-hidden>
          <span style={{ width: `${((index + 1) / steps.length) * 100}%` }} />
        </div>
        <div data-bbt="foot">
          {index === 0 ? (
            <button type="button" data-bbt="button" data-variant="ghost" onClick={finish}>
              {UI.skip[lang]}
            </button>
          ) : (
            <button type="button" data-bbt="button" data-variant="ghost" onClick={() => go(-1)}>
              {UI.back[lang]}
            </button>
          )}
          {compact ? null : <span data-bbt="hint">{UI.keys[lang]}</span>}
          <button
            type="button"
            data-bbt="button"
            data-variant="primary"
            ref={nextRef}
            onClick={() => (last ? finish() : go(1))}
          >
            {last ? UI.done[lang] : UI.next[lang]}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
