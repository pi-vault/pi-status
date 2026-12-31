import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionMetrics } from "../shared/types.ts";
import { aggregateSessionMetrics } from "./resolve-footer.ts";

export interface SessionStats {
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
  sessionMetrics: SessionMetrics;
  /** Undefined when the branch could not be read. */
  branchEntryCount: number | undefined;
}

export interface SessionStatsCache {
  read(ctx: ExtensionContext): SessionStats;
  clear(): void;
}

type SessionEntries = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;

/**
 * Under a virtual model, Pi takes the context window from the model that answered last. Returns a
 * reader for that window, because it can change without a new entry.
 */
function createRoutedWindowReader(branch: SessionEntries) {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
    const { provider, model, stopReason } = entry.message;
    if (stopReason === "error" || stopReason === "aborted") continue;
    return (ctx: ExtensionContext) => ctx.modelRegistry.find(provider, model)?.contextWindow;
  }
  return () => undefined;
}

function readBranch(ctx: ExtensionContext): SessionEntries | undefined {
  try {
    return ctx.sessionManager.getBranch();
  } catch {
    return undefined;
  }
}

/**
 * Caches the values that need a scan of the whole session, because surfaces redraw on every frame.
 * Entries are append-only and each append moves the leaf, so the leaf ID detects new entries.
 * `/tree` can return to an earlier leaf after entries were added elsewhere: call `clear()` then.
 */
export function createSessionStatsCache(): SessionStatsCache {
  let cached:
    | {
        key: readonly unknown[];
        readRoutedWindow: (ctx: ExtensionContext) => number | undefined;
        routedWindow: number | undefined;
        stats: SessionStats;
      }
    | undefined;

  return {
    read(ctx) {
      const { sessionManager, model } = ctx;
      const key = [
        sessionManager,
        sessionManager.getSessionId(),
        sessionManager.getLeafId(),
        model,
        model?.contextWindow,
      ];
      if (
        cached?.key.every((value, index) => value === key[index]) &&
        cached.readRoutedWindow(ctx) === cached.routedWindow
      ) {
        return cached.stats;
      }

      const branch = readBranch(ctx);
      const stats: SessionStats = {
        contextUsage: ctx.getContextUsage(),
        sessionMetrics: aggregateSessionMetrics(sessionManager.getEntries()),
        branchEntryCount: branch?.length,
      };
      if (branch) {
        const readRoutedWindow = createRoutedWindowReader(branch);
        cached = { key, readRoutedWindow, routedWindow: readRoutedWindow(ctx), stats };
      }
      return stats;
    },
    clear() {
      cached = undefined;
    },
  };
}
