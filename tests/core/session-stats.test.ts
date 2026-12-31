import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createSessionStatsCache } from "../../src/core/session-stats.ts";
import { createContext } from "../helpers.ts";

const usage = (input: number) => ({
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function harness() {
  const manager = SessionManager.inMemory("/tmp");
  const add = (input: number) => manager.appendUsage("test", "p", "m", usage(input));
  add(10);
  const getContextUsage = vi.fn(() => ({ tokens: 1, contextWindow: 100, percent: 1 }));
  const getEntries = vi.spyOn(manager, "getEntries");
  const base = { sessionManager: manager, getContextUsage, model: { contextWindow: 100 } as never };
  const context = (overrides: Partial<ExtensionContext> = {}) =>
    createContext({ ...base, ...overrides });
  return { manager, add, getContextUsage, getEntries, context };
}

describe("createSessionStatsCache", () => {
  it("scans once while nothing changed, across context objects", () => {
    const h = harness();
    const cache = createSessionStatsCache();
    const first = cache.read(h.context());
    expect(cache.read(h.context())).toBe(first);
    expect(h.getEntries).toHaveBeenCalledTimes(1);
    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
    expect(first.branchEntryCount).toBe(1);
  });

  it("recomputes after an append", () => {
    const h = harness();
    const cache = createSessionStatsCache();
    cache.read(h.context());
    h.add(5);
    expect(cache.read(h.context()).sessionMetrics.inputTokens).toBe(15);
  });

  it("recomputes when the model, its context window, or the session changes", () => {
    const h = harness();
    const cache = createSessionStatsCache();
    const model = { contextWindow: 100 };
    cache.read(h.context({ model: model as never }));
    model.contextWindow = 200;
    cache.read(h.context({ model: model as never }));
    cache.read(h.context({ model: { contextWindow: 200 } as never }));
    expect(h.getContextUsage).toHaveBeenCalledTimes(3);
    const other = harness();
    other.add(1);
    expect(cache.read(other.context()).sessionMetrics.inputTokens).toBe(11);
  });

  it("recomputes after clear when the leaf is unchanged but entries were added", () => {
    const h = harness();
    const leaf = h.manager.getLeafId() as string;
    const cache = createSessionStatsCache();
    cache.read(h.context());
    h.add(5);
    h.manager.branch(leaf);
    cache.clear();
    expect(cache.read(h.context()).sessionMetrics.inputTokens).toBe(15);
  });

  it("does not cache a failed read", () => {
    const h = harness();
    const cache = createSessionStatsCache();
    h.getContextUsage.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(() => cache.read(h.context())).toThrow("boom");
    expect(cache.read(h.context()).sessionMetrics.inputTokens).toBe(10);
  });

  it("recomputes when only the session manager or only the session ID changes", () => {
    const stub = (id: string, input: number) =>
      ({
        getSessionId: () => id,
        getLeafId: () => null,
        getBranch: () => [],
        getEntries: () => [{ type: "usage", usage: usage(input) }],
      }) as unknown as ExtensionContext["sessionManager"];
    const model = undefined;
    const cache = createSessionStatsCache();
    const read = (sessionManager: ExtensionContext["sessionManager"]) =>
      cache.read(createContext({ sessionManager, model })).sessionMetrics.inputTokens;

    expect(read(stub("a", 1))).toBe(1);
    expect(read(stub("a", 2))).toBe(2);

    const reused = stub("a", 3);
    expect(read(reused)).toBe(3);
    Object.assign(reused, stub("b", 4));
    expect(read(reused)).toBe(4);
  });

  it("recomputes when the limits of the model a virtual model routed to change", () => {
    const h = harness();
    const respond = (model: string, stopReason: "stop" | "error") =>
      h.manager.appendMessage({
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "p",
        model,
        usage: usage(1),
        stopReason,
        timestamp: 0,
      });
    respond("routed", "stop");
    respond("failed", "error");
    const windows: Record<string, number> = { routed: 100, failed: 100 };
    const find = (_provider: string, id: string) => ({ contextWindow: windows[id] });
    const modelRegistry = { find } as unknown as ExtensionContext["modelRegistry"];
    const cache = createSessionStatsCache();
    cache.read(h.context({ modelRegistry }));
    windows.failed = 200;
    cache.read(h.context({ modelRegistry }));
    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
    windows.routed = 200;
    cache.read(h.context({ modelRegistry }));
    expect(h.getContextUsage).toHaveBeenCalledTimes(2);
  });

  it("keeps totals and context usage when only the branch read fails, and retries it", () => {
    const h = harness();
    const cache = createSessionStatsCache();
    vi.spyOn(h.manager, "getBranch").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    const failed = cache.read(h.context());
    expect(failed.sessionMetrics.inputTokens).toBe(10);
    expect(failed.contextUsage?.percent).toBe(1);
    expect(failed.branchEntryCount).toBeUndefined();
    expect(cache.read(h.context()).branchEntryCount).toBe(1);
  });
});
