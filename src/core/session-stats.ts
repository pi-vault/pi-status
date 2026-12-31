import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionMetrics } from "../shared/types.ts";
import { aggregateSessionMetrics } from "./resolve-footer.ts";

/** Pi's marker for virtual models (`VIRTUAL_MODEL_API` in its `virtual-models.ts`, not exported). */
const VIRTUAL_MODEL_API = "pi-virtual";

export interface SessionStats {
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
  sessionMetrics: SessionMetrics;
  branchEntryCount: number;
}

export interface SessionStatsCache {
  read(ctx: ExtensionContext): SessionStats;
  clear(): void;
}

type ModelRef = { provider: string; model: string };

/**
 * Under a virtual model, Pi uses the context window of the model that gave the latest successful
 * response still in context. That window can change without a new entry.
 */
function findRoutedModel(ctx: ExtensionContext): ModelRef | undefined {
  if (ctx.model?.api !== VIRTUAL_MODEL_API) return undefined;
  const { messages } = ctx.sessionManager.buildSessionProjection();
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    if (message.stopReason !== "error" && message.stopReason !== "aborted") return message;
  }
  return undefined;
}

function readWindow(ctx: ExtensionContext, routed: ModelRef | undefined): number | undefined {
  return routed && ctx.modelRegistry.find(routed.provider, routed.model)?.contextWindow;
}

/**
 * Caches the values that need a scan of the whole session, because surfaces redraw on every frame.
 * Entries are append-only and each append moves the leaf, so the leaf ID detects new entries.
 * `/tree` can return to an earlier leaf after entries were added elsewhere: call `clear()` then.
 */
export function createSessionStatsCache(): SessionStatsCache {
  let cached: { key: readonly unknown[]; routed?: ModelRef; stats: SessionStats } | undefined;

  const createKey = (ctx: ExtensionContext, routed: ModelRef | undefined) => [
    ctx.sessionManager,
    ctx.sessionManager.getSessionId(),
    ctx.sessionManager.getLeafId(),
    ctx.model,
    ctx.model?.contextWindow,
    readWindow(ctx, routed),
  ];

  return {
    read(ctx) {
      if (cached) {
        const { key, routed, stats } = cached;
        if (createKey(ctx, routed).every((value, index) => value === key[index])) return stats;
      }

      const stats: SessionStats = {
        contextUsage: ctx.getContextUsage(),
        sessionMetrics: aggregateSessionMetrics(ctx.sessionManager.getEntries()),
        branchEntryCount: ctx.sessionManager.getBranch().length,
      };
      const routed = findRoutedModel(ctx);
      cached = { key: createKey(ctx, routed), routed, stats };
      return stats;
    },
    clear() {
      cached = undefined;
    },
  };
}
