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
    const respond = (model: string, stopReason: "stop" | "error" | "aborted" = "stop") =>
      h.manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "x" }],
        api: "openai-completions",
        provider: "p",
        model,
        usage: usage(1),
        stopReason,
        timestamp: 0,
      });
    respond("older");
    respond("routed");
    const omitted = respond("omitted");
    respond("failed", "error");
    respond("aborted", "aborted");
    h.manager.appendContextEdit(omitted, null);

    const windows = new Map<string, number>();
    const find = (provider: string, id: string) => ({
      contextWindow: windows.get(`${provider}/${id}`) ?? 100,
    });
    const overrides = {
      model: { api: "pi-virtual", contextWindow: 100 } as never,
      modelRegistry: { find } as unknown as ExtensionContext["modelRegistry"],
    };
    const cache = createSessionStatsCache();
    cache.read(h.context(overrides));
    for (const id of ["p/older", "p/omitted", "p/failed", "p/aborted", "other/routed"]) {
      windows.set(id, 200);
    }
    cache.read(h.context(overrides));
    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
    windows.set("p/routed", 200);
    cache.read(h.context(overrides));
    expect(h.getContextUsage).toHaveBeenCalledTimes(2);
  });

  it("does not look up models on redraws when the selected model is not virtual", () => {
    const h = harness();
    h.manager.appendMessage({
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: "p",
      model: "m",
      usage: usage(1),
      stopReason: "stop",
      timestamp: 0,
    });
    const find = vi.fn();
    const modelRegistry = { find } as unknown as ExtensionContext["modelRegistry"];
    const cache = createSessionStatsCache();
    cache.read(h.context({ modelRegistry }));
    cache.read(h.context({ modelRegistry }));
    expect(find).not.toHaveBeenCalled();
  });
});
