import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionMetrics } from "../shared/types.ts";
import { aggregateSessionMetrics } from "./resolve-footer.ts";

export interface SessionStats {
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
  sessionMetrics: SessionMetrics;
  branchEntryCount: number;
}

export interface SessionStatsCache {
  read(ctx: ExtensionContext): SessionStats;
  clear(): void;
}

/**
 * Caches the values that need a scan of the whole session, because surfaces redraw on every frame.
 * Entries are append-only and each append moves the leaf, so the leaf ID detects new entries.
 * `/tree` can return to an earlier leaf after entries were added elsewhere: call `clear()` then.
 */
export function createSessionStatsCache(): SessionStatsCache {
  let cached: { key: readonly unknown[]; stats: SessionStats } | undefined;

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
      if (cached?.key.every((value, index) => value === key[index])) return cached.stats;

      const stats: SessionStats = {
        contextUsage: ctx.getContextUsage(),
        sessionMetrics: aggregateSessionMetrics(sessionManager.getEntries()),
        branchEntryCount: sessionManager.getBranch().length,
      };
      cached = { key, stats };
      return stats;
    },
    clear() {
      cached = undefined;
    },
  };
}
