import { compositeTuiLine, matchesKey } from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import {
  createFullscreenSidebarLayout,
  isFullscreenTui,
  type FullscreenSidebarLayout,
} from "./fullscreen-layout.ts";
import type { SidebarMode } from "../shared/types.ts";

const ENABLE_MOUSE = "[?1002h[?1006h";
const DISABLE_MOUSE = "[?1006l[?1002l";
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC byte is required for SGR mouse parsing
const SGR_MOUSE = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])$/;

export interface SgrMouseEvent {
  button: number;
  x: number;
  y: number;
  release: boolean;
  motion: boolean;
}

export function parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
  const match = data.match(SGR_MOUSE);
  if (!match) return undefined;
  const button = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (![button, x, y].every(Number.isFinite) || x < 1 || y < 1) return undefined;
  return { button, x, y, release: match[4] === "m", motion: (button & 32) !== 0 };
}

export const DEFAULT_SIDEBAR_WIDTH = 44;
export const MIN_SIDEBAR_WIDTH = 28;
export const MAX_SIDEBAR_WIDTH = 72;
export const MIN_MAIN_WIDTH = 64;
export const AUTO_MAIN_WIDTH = 80;
export const AUTO_REOPEN_MARGIN = 8;

/** Auto mode collapses below `80 + sidebar` and reopens only `AUTO_REOPEN_MARGIN` columns above that. */
export function autoSidebarVisible(
  terminalWidth: number,
  sidebarWidth: number,
  wasVisible: boolean,
): boolean {
  const threshold = AUTO_MAIN_WIDTH + sidebarWidth;
  return terminalWidth >= (wasVisible ? threshold : threshold + AUTO_REOPEN_MARGIN);
}

const finiteInteger = (value: number, fallback: number): number =>
  Number.isFinite(value) ? Math.trunc(value) : fallback;

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(maximum, Math.max(minimum, value));

export interface SplitPaneControllerOptions {
  defaultSidebarWidth?: number;
  mode?: SidebarMode;
  minSidebarWidth?: number;
  maxSidebarWidth?: number;
  minMainWidth?: number;
  onError?(error: unknown): void;
  subscribeInput?(
    handler: (data: string) => { consume?: boolean; data?: string } | undefined,
  ): () => void;
  onResizeChange?(resizing: boolean): void;
  /** A confirmed resize (Enter, or mouse release after a drag) changed the width. */
  onResizeCommit?(width: number): void;
  onWarning?(message: string): void;
}

type TrailingRenderer = (width: number, height: number) => readonly string[];

export interface SplitPaneController {
  attach(tui: TUI, renderTrailing?: TrailingRenderer): void;
  show(): void;
  hide(): void;
  setSidebarWidth(width: number): void;
  getSidebarWidth(): number;
  setMode(mode: SidebarMode): void;
  /** Fullscreen only: wrap Pi's current layout root again, e.g. after something replaced it. */
  syncLayout(): void;
  isFullscreen(): boolean;
  getMode(): SidebarMode;
  isEnabled(): boolean;
  isVisibleAtWidth(terminalWidth: number): boolean;
  getEffectiveWidth(): number;
  beginResize(): boolean;
  finishResize(): void;
  cancelResize(): void;
  isResizing(): boolean;
  requestRender(): void;
  dispose(): void;
}

type RenderFunction = TUI["render"];

function composeTrailingColumn(
  baseLines: readonly string[],
  trailingLines: readonly string[],
  terminalWidth: number,
  reservedWidth: number,
  terminalHeight: number,
): string[] {
  const safeHeight = Math.max(0, Math.trunc(terminalHeight));
  const visibleTrailing = safeHeight === 0 ? [] : trailingLines.slice(-safeHeight);
  const totalLines = Math.max(baseLines.length, safeHeight);
  const viewportStart = totalLines - safeHeight;
  const trailingStart = totalLines - visibleTrailing.length;
  const startCol = terminalWidth - reservedWidth;

  return Array.from({ length: totalLines }, (_, index) => {
    if (index < viewportStart) return baseLines[index] ?? "";
    return compositeTuiLine(
      baseLines[index] ?? "",
      index >= trailingStart ? (visibleTrailing[index - trailingStart] ?? "") : "",
      startCol,
      reservedWidth,
      terminalWidth,
    );
  });
}

export function createSplitPaneController(
  options: SplitPaneControllerOptions = {},
): SplitPaneController {
  const minimumSidebar = Math.max(
    1,
    finiteInteger(options.minSidebarWidth ?? MIN_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH),
  );
  const maximumSidebar = Math.max(
    minimumSidebar,
    finiteInteger(options.maxSidebarWidth ?? MAX_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
  );
  const minimumMain = Math.max(
    1,
    finiteInteger(options.minMainWidth ?? MIN_MAIN_WIDTH, MIN_MAIN_WIDTH),
  );
  let sidebarWidth = clamp(
    finiteInteger(options.defaultSidebarWidth ?? DEFAULT_SIDEBAR_WIDTH, DEFAULT_SIDEBAR_WIDTH),
    minimumSidebar,
    maximumSidebar,
  );
  let tui: TUI | undefined;
  let originalRender: RenderFunction | undefined;
  let wrappedRender: RenderFunction | undefined;
  let trailingRenderer: TrailingRenderer | undefined;
  let mode: SidebarMode = options.mode ?? "manual";
  let autoVisible = true;
  let enabled = false;
  let disposed = false;
  let resizing = false;
  let resizeStartWidth = sidebarWidth;
  // The width the user picked during this resize. A terminal shrink can clamp `sidebarWidth` below it.
  let chosenWidth = sidebarWidth;
  let dragging = false;
  let unsubscribeInput: (() => void) | undefined;
  let mouseReportingEnabled = false;
  let layout: FullscreenSidebarLayout | undefined;
  let controller: SplitPaneController;

  const safely = (action: () => unknown) => {
    try {
      const result = action();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Cleanup and error reporting are best effort; continue with remaining actions.
    }
  };

  // In auto mode this reports the state from the last render; only rendering advances the hysteresis.
  const visibleAt = (terminalWidth: number): boolean =>
    enabled &&
    Number.isFinite(terminalWidth) &&
    terminalWidth >= minimumMain + minimumSidebar &&
    (mode !== "auto" || autoVisible);

  const effectiveSidebarWidth = (terminalWidth: number): number => {
    if (!visibleAt(terminalWidth)) return 0;
    return clamp(
      sidebarWidth,
      minimumSidebar,
      Math.min(maximumSidebar, terminalWidth - minimumMain),
    );
  };

  // Keeps the fullscreen HStack basis in step with `sidebarWidth`; never wraps a foreign root.
  const requestRender = () => {
    safely(() => layout?.refresh());
    tui?.requestRender();
  };

  const stopResize = (restore: boolean) => {
    if (!resizing && !mouseReportingEnabled && !unsubscribeInput) return;
    const commit = !restore && resizing && chosenWidth !== resizeStartWidth;
    if (restore) sidebarWidth = resizeStartWidth;
    const shouldDisableMouse = mouseReportingEnabled;
    const unsubscribe = unsubscribeInput;
    dragging = false;
    resizing = false;
    mouseReportingEnabled = false;
    unsubscribeInput = undefined;
    if (shouldDisableMouse) safely(() => tui?.terminal.write(DISABLE_MOUSE));
    if (unsubscribe) safely(unsubscribe);
    safely(() => options.onResizeChange?.(false));
    if (commit) safely(() => options.onResizeCommit?.(chosenWidth));
    safely(requestRender);
  };

  const reconcileResizeWidth = (terminalWidth: number) => {
    if (!resizing) return;
    if (!visibleAt(terminalWidth)) {
      stopResize(true);
      return;
    }
    const effectiveMax = Math.min(maximumSidebar, terminalWidth - minimumMain);
    sidebarWidth = clamp(sidebarWidth, minimumSidebar, Math.max(minimumSidebar, effectiveMax));
  };

  const installLayout = () => {
    if (!layout) return;
    try {
      layout.install();
    } catch (error) {
      layout.restore();
      enabled = false;
      safely(() => options.onError?.(error));
    }
  };

  const attach = (nextTui: TUI, renderTrailing?: TrailingRenderer) => {
    if (disposed) throw new Error("Cannot attach a disposed split pane");
    if (tui === nextTui) return;
    if (tui) throw new Error("Split pane is already attached to another TUI");
    tui = nextTui;
    trailingRenderer = renderTrailing;
    if (isFullscreenTui(nextTui)) {
      layout = createFullscreenSidebarLayout({
        tui: nextTui,
        sidebar: {
          render: (width) => {
            try {
              const height = Math.max(0, Math.trunc(nextTui.terminal.rows));
              return [...(trailingRenderer?.(width, height) ?? [])];
            } catch (error) {
              safely(() => options.onError?.(error));
              return [];
            }
          },
          invalidate() {},
        },
        getSidebarWidth: () => sidebarWidth,
        isSidebarVisible: (width) => {
          if (enabled && mode === "auto" && Number.isFinite(width)) {
            autoVisible = autoSidebarVisible(width, sidebarWidth, autoVisible);
          }
          reconcileResizeWidth(width);
          return visibleAt(width);
        },
        minMainWidth: minimumMain,
        minSidebarWidth: minimumSidebar,
        maxSidebarWidth: maximumSidebar,
      });
      requestRender();
      return;
    }
    originalRender = nextTui.render;
    const previousRender = nextTui.render;
    wrappedRender = function (this: TUI, terminalWidth: number): readonly string[] {
      if (enabled && mode === "auto" && Number.isFinite(terminalWidth)) {
        autoVisible = autoSidebarVisible(terminalWidth, sidebarWidth, autoVisible);
      }
      reconcileResizeWidth(terminalWidth);
      const reserved = effectiveSidebarWidth(terminalWidth);
      let baseLines: readonly string[];
      try {
        baseLines = previousRender.call(nextTui, terminalWidth - reserved);
      } catch (error) {
        stopResize(true);
        enabled = false;
        safely(() => options.onError?.(error));
        return previousRender.call(nextTui, terminalWidth);
      }
      if (reserved === 0 || !trailingRenderer) return baseLines;
      const height = Math.max(0, Math.trunc(nextTui.terminal.rows));
      try {
        const trailingLines = trailingRenderer(reserved, height);
        return composeTrailingColumn(baseLines, trailingLines, terminalWidth, reserved, height);
      } catch (error) {
        safely(() => options.onError?.(error));
        return baseLines;
      }
    };
    nextTui.render = wrappedRender;
    requestRender();
  };

  const handleResizeInput = (data: string): { consume?: boolean; data?: string } | undefined => {
    const mouse = parseSgrMouseEvent(data);
    // Pi's fullscreen viewport owns the mouse; resize is keyboard-only there.
    if (mouse && layout) return undefined;
    if (mouse) {
      if (mouse.release) {
        if (dragging) stopResize(false);
        return { consume: true };
      }
      if (!mouse.motion && (mouse.button & 3) === 0 && (mouse.button & 64) === 0) {
        const dividerX = (tui?.terminal.columns ?? 0) - sidebarWidth + 1;
        if (Math.abs(mouse.x - dividerX) <= 1) dragging = true;
        return { consume: true };
      }
      if (mouse.motion && dragging && tui) {
        const proposed = tui.terminal.columns - mouse.x + 1;
        const effectiveMax = Math.min(maximumSidebar, tui.terminal.columns - minimumMain);
        sidebarWidth = clamp(proposed, minimumSidebar, Math.max(minimumSidebar, effectiveMax));
        chosenWidth = sidebarWidth;
        requestRender();
      }
      return { consume: true };
    }
    if (matchesKey(data, "shift+left")) {
      controller.setSidebarWidth(sidebarWidth + 4);
      chosenWidth = sidebarWidth;
      return { consume: true };
    }
    if (matchesKey(data, "shift+right")) {
      controller.setSidebarWidth(sidebarWidth - 4);
      chosenWidth = sidebarWidth;
      return { consume: true };
    }
    if (matchesKey(data, "left")) {
      controller.setSidebarWidth(sidebarWidth + 1);
      chosenWidth = sidebarWidth;
      return { consume: true };
    }
    if (matchesKey(data, "right")) {
      controller.setSidebarWidth(sidebarWidth - 1);
      chosenWidth = sidebarWidth;
      return { consume: true };
    }
    if (matchesKey(data, "enter")) {
      stopResize(false);
      return { consume: true };
    }
    if (matchesKey(data, "escape")) {
      stopResize(true);
      return { consume: true };
    }
    return undefined;
  };

  controller = {
    attach,
    show() {
      if (disposed || enabled) return;
      autoVisible = true;
      enabled = true;
      installLayout();
      requestRender();
    },
    hide() {
      stopResize(true);
      if (!enabled) return;
      enabled = false;
      safely(() => layout?.restore());
      requestRender();
    },
    syncLayout() {
      if (disposed || !enabled) return;
      installLayout();
      requestRender();
    },
    isFullscreen: () => layout !== undefined,
    setSidebarWidth(width: number) {
      const next = clamp(finiteInteger(width, sidebarWidth), minimumSidebar, maximumSidebar);
      if (next === sidebarWidth) return;
      sidebarWidth = next;
      requestRender();
    },
    getSidebarWidth: () => sidebarWidth,
    setMode(next: SidebarMode) {
      if (disposed || next === mode) return;
      stopResize(true);
      mode = next;
      autoVisible = true;
      requestRender();
    },
    getMode: () => mode,
    getEffectiveWidth: () => {
      const cols = tui?.terminal.columns ?? 0;
      return visibleAt(cols) ? effectiveSidebarWidth(cols) : 0;
    },
    beginResize() {
      if (mode === "auto") {
        options.onWarning?.("Sidebar resize is off in auto mode");
        return false;
      }
      if (resizing) return true;
      if (!tui || !enabled) {
        options.onWarning?.("pi-status sidebar is not ready to resize");
        return false;
      }
      if (!visibleAt(tui.terminal.columns)) {
        options.onWarning?.("Terminal is too narrow to resize the pi-status sidebar");
        return false;
      }
      if (!options.subscribeInput) {
        options.onWarning?.("Terminal input is unavailable for sidebar resizing");
        return false;
      }
      sidebarWidth = effectiveSidebarWidth(tui.terminal.columns);
      resizeStartWidth = sidebarWidth;
      chosenWidth = sidebarWidth;
      dragging = false;
      resizing = true;
      try {
        unsubscribeInput = options.subscribeInput(handleResizeInput);
        if (!layout) {
          mouseReportingEnabled = true;
          tui.terminal.write(ENABLE_MOUSE);
        }
        options.onResizeChange?.(true);
        requestRender();
        return true;
      } catch (error) {
        stopResize(true);
        safely(() => options.onError?.(error));
        return false;
      }
    },
    finishResize: () => stopResize(false),
    cancelResize: () => stopResize(true),
    isResizing: () => resizing,
    isEnabled: () => enabled,
    isVisibleAtWidth: visibleAt,
    requestRender,
    dispose() {
      if (disposed) return;
      stopResize(true);
      disposed = true;
      enabled = false;
      safely(() => layout?.restore());
      layout = undefined;
      if (tui && originalRender && tui.render === wrappedRender) tui.render = originalRender;
      tui?.requestRender();
      tui = undefined;
      originalRender = undefined;
      wrappedRender = undefined;
      trailingRenderer = undefined;
    },
  };
  return controller;
}
