# Session Stats Cache and Pi 1.12 Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop pi-status rescanning the whole session on every redraw, on current dependencies and the Pi 1.12 API.

**Architecture:** Update dependencies first so later work is checked against Pi 1.12. Then count `usage` entries, and finally put all session-wide reads behind one cache keyed by session position.

**Tech Stack:** TypeScript 7.1, Vitest 5.1, Biome 2.6, pnpm 12, Pi extension API 1.12

**Spec:** `docs/superpowers/specs/2026-12-31-session-stats-cache-design.md`

## Global Constraints

- Exact dependency targets: `@biomejs/biome` 2.6.12, `@earendil-works/pi-coding-agent` 1.12.0, `@earendil-works/pi-tui` 1.12.0, `@types/node` 26.6.12, `typescript` 7.1.2, `vitest` 5.1.2. Do not move to anything newer.
- Supported Node.js: `^24.24.0 || >=26.15.1`, the patched release on each LTS line. CI tests exactly 24.24.0 and 26.15.1; releases build on 26.15.1.
- `@pi-vault/pi-usage` stays `^0.7.1`; peer dependencies stay `*`.
- README keeps "Pi 1.5.2 or newer is required".
- Do not bump the package version or publish.
- Work on branch `20261231-session-stats-cache`.

## Review Focus

- `/tree` back to an already cached entry after the session grew: totals include the new entries (Task 3, both test files).
- `/new` or `/resume`: no totals from the previous session (Task 3, "session changes").
- Model switch without a new entry: context percentage uses the new window (Task 3, "model").
- A read that throws once: the next render recovers (Task 3, "failed read").
- Malformed `usage` entry: ignored, no `NaN` (Task 2).

---

### Task 1: Update dependencies and Pi 1.12 types

**Files:**
- Modify: `package.json`, `pnpm-lock.yaml`, `biome.json`
- Modify: `.github/workflows/quality.yml`, `.github/workflows/release.yml`, `README.md`
- Modify: `src/tui/split-pane.ts` (`wrappedRender` in `attach`), `tests/tui/split-pane.test.ts` (`strip`)
- Reformat only: `src/core/workspace-pulse.ts`, `src/shared/types.ts`, `src/tui/sidebar-panels.ts`

**Interfaces:**
- Produces: a repo that passes `pnpm check` on the versions above. No runtime API changes.

- [ ] **Step 1: Set the versions** in `package.json` `devDependencies`, each with a `^` prefix. Edit by hand; `pnpm add` reformats unrelated lines.

- [ ] **Step 2: Install, applying the 48-hour rule to transitive packages too**

Run: `pnpm install --config.minimumReleaseAge=2880 && pnpm ls --depth 0`
Expected: exactly the versions in Global Constraints. If pnpm rejects a transitive package as too new, stop and report it.

- [ ] **Step 3: Confirm the expected type errors**

Run: `pnpm typecheck`
Expected: FAIL with three TS4104 errors: two in `src/tui/split-pane.ts`, one in `tests/tui/split-pane.test.ts`.

- [ ] **Step 4: Fix the types.** Change `string[]` to `readonly string[]` for the return type of `wrappedRender`, for `let baseLines`, and for the `lines` parameter of the test's `strip`. No casts or copies.

- [ ] **Step 5: Migrate Biome and format**

Run: `pnpm exec biome migrate --write && pnpm format && git diff --stat`
Expected: `biome.json` schema is 2.6.12. Only the three "Reformat only" files change beyond the files edited above.

- [ ] **Step 6: Require patched Node releases**
  - `package.json`: set `engines.node` to `^24.24.0 || >=26.15.1`.
  - `README.md` line 5 (badge): alt text `Node ^24.24.0 || >=26.15.1`, image path `node-%5E24.24.0%20%7C%7C%20%3E%3D26.15.1-339933`. Keep the rest of the URL.
  - `README.md` line 303 (tested Pi baseline): change both `1.5.2` versions to `1.12.0`. Line 48, the minimum version, stays.
  - `README.md` line 304: `` The extension requires Node.js `^24.24.0 || >=26.15.1`. ``
  - `.github/workflows/release.yml`: `node-version: "26.15.1"`.
  - `.github/workflows/quality.yml`: rename the existing job from `quality` to `test`, add the matrix, and set its `node-version: ${{ matrix.node }}`. Then add a new `quality` job. The `master` ruleset requires a check named exactly `quality`, and a matrix job would report as `quality (24.24.0)` instead, blocking every PR.

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: ["24.24.0", "26.15.1"]
    # existing steps

  quality:
    needs: test
    if: always()
    runs-on: ubuntu-latest
    steps:
      - name: Require every Node version to pass
        run: test "${{ needs.test.result }}" = "success"
```

  Leave the pnpm version and old `CHANGELOG.md` entries alone.

Run: `git grep -nE '24\.15\.0|node-version: "24"' -- .github package.json README.md`
Expected: no output.

- [ ] **Step 7: Verify on both Node versions**

Run: `node -v && pnpm check`
Expected: `v26.15.1`, then PASS, 37 files and 1082 tests.

Run: `npx -y -p node@24.24.0 -c 'node -v && pnpm check'`
Expected: `v24.24.0`, then the same result.

- [ ] **Step 8: Commit**

```bash
git add package.json pnpm-lock.yaml biome.json README.md .github/workflows src tests
git commit -m "chore!: require patched Node releases, update dependencies and Pi 1.12 types"
```

### Task 2: Count `usage` entries in session totals

**Files:**
- Modify: `src/core/resolve-footer.ts` (`aggregateSessionMetrics`)
- Test: `tests/core/resolve-footer.test.ts`

**Interfaces:**
- Produces: `export function aggregateSessionMetrics(entries: readonly unknown[]): SessionMetrics`

- [ ] **Step 1: Write the failing test** in `describe("buildSnapshot")`

```ts
it("counts usage entries without changing the latest cache hit", () => {
  const entries = [
    {
      type: "message",
      message: { role: "assistant", usage: { input: 50, cacheRead: 50, cacheWrite: 0 } },
    },
    {
      type: "usage",
      kind: "cache_warm",
      usage: { input: 10, output: 2, totalTokens: 112, cacheRead: 100, cost: { total: 0.01 } },
    },
    { type: "usage", kind: "subagent", usage: { input: Number.NaN, cost: { total: -1 } } },
  ];
  expect(buildSnapshot(makeInput({ entries })).sessionMetrics).toEqual({
    inputTokens: 60,
    outputTokens: 2,
    totalTokens: 112,
    cacheReadTokens: 150,
    cacheWriteTokens: 0,
    latestCacheHitPercent: 50,
    costUsd: 0.01,
  });
});
```

- [ ] **Step 2: Run it**

Run: `pnpm vitest run tests/core/resolve-footer.test.ts`
Expected: FAIL; `inputTokens` is 50, not 60.

- [ ] **Step 3: Implement.** Export `aggregateSessionMetrics`, and treat `type === "usage"` like `compaction` in both places it checks the entry type.

- [ ] **Step 4: Verify**

Run: `pnpm check`
Expected: PASS, 1083 tests.

- [ ] **Step 5: Commit**

```bash
git add src/core/resolve-footer.ts tests/core/resolve-footer.test.ts
git commit -m "fix: count usage entries in session totals"
```

### Task 3: Cache session stats

**Files:**
- Create: `src/core/session-stats.ts`
- Modify: `src/core/resolve-footer.ts`, `src/index.ts`, `CHANGELOG.md`
- Test: create `tests/core/session-stats.test.ts`; modify `tests/index.test.ts`
- Fixtures: `tests/helpers.ts`, `tests/index-save.test.ts`, `tests/index-sidebar-layout.test.ts`, `tests/core/resolve-footer.test.ts`, `tests/tui/dashboard.test.ts`, `tests/tui/dashboard-render.test.ts`

**Interfaces:**
- Consumes: `aggregateSessionMetrics` from Task 2.
- Produces:

```ts
export interface SessionStats {
  contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
  sessionMetrics: SessionMetrics;
  branchEntryCount: number;
}
export interface SessionStatsCache {
  read(ctx: ExtensionContext): SessionStats;
  clear(): void;
}
export function createSessionStatsCache(): SessionStatsCache;
```

- `SnapshotInput` replaces `entries: readonly unknown[]` with `sessionMetrics: SessionMetrics`.

- [ ] **Step 1: Write the failing unit tests** in `tests/core/session-stats.test.ts`

```ts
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
});
```

- [ ] **Step 2: Write the failing wiring test** in `tests/index.test.ts`, `describe("extension wiring")`

```ts
it("reuses session totals across footer renders and refreshes them on session_tree", () => {
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(
    join(agentDir, "extensions", "statusline.json"),
    JSON.stringify({
      sidebarEnabled: false,
      zones: { topLeft: ["session-cost"], topRight: [], bottomLeft: [], bottomRight: [] },
      extensionSegments: { hidden: [] },
    }),
    "utf8",
  );
  const { pi, handlers } = buildPiWithHandlers();
  const footerSpy = buildSetFooterSpy();
  const entries = [{ type: "usage", usage: { cost: { total: 0.01 } } }];
  const getEntries = vi.fn(() => entries);
  createExtension(pi);
  const ctx = createContext({
    sessionManager: {
      getSessionId: () => "abcdef123456",
      getSessionFile: () => undefined,
      getLeafId: () => "leaf",
      getBranch: () => [],
      getEntries,
    } as unknown as ExtensionContext["sessionManager"],
    ui: { ...createContext().ui, setFooter: footerSpy.setFooter },
  });
  for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
  getEntries.mockClear();
  for (let i = 0; i < 5; i++) expect(renderWithFactory(footerSpy.calls[0])).toContain("$0.0100");
  expect(getEntries.mock.calls.length).toBeLessThanOrEqual(1);

  entries.push({ type: "usage", usage: { cost: { total: 0.02 } } });
  for (const handler of handlers.get("session_tree") ?? []) handler({}, ctx);
  expect(renderWithFactory(footerSpy.calls.at(-1) as never)).toContain("$0.0300");
});
```

- [ ] **Step 3: Run both**

Run: `pnpm vitest run tests/core/session-stats.test.ts tests/index.test.ts`
Expected: FAIL; the module is missing, and `getEntries` is called 5 times.

- [ ] **Step 4: Implement `src/core/session-stats.ts`.** Keep one cached result, keyed by `ctx.sessionManager` (reference), `getSessionId()`, `getLeafId()`, `ctx.model` (reference) and `ctx.model?.contextWindow`. Store it only after all three values are computed.

- [ ] **Step 5: Wire it in**
  - `resolve-footer.ts`: `buildSnapshot` uses `input.sessionMetrics` and no longer aggregates.
  - `index.ts`: create one cache per extension instance. `currentFooterInput` reads `contextUsage` and `sessionMetrics` from it.
  - `index.ts`: `buildCurrentSidebarSnapshot` reads `branchEntryCount` from it, inside the existing `safeRead`.
  - `index.ts`: call `clear()` first in `session_start`, and in `session_tree` right after its stale-session guard.

- [ ] **Step 6: Update the fixtures**
  - Add `getLeafId: () => null` to every mock `sessionManager` that defines `getEntries` and lacks it.
  - Where tests pass `entries` to `buildSnapshot`, pass `sessionMetrics: aggregateSessionMetrics(entries)`.
  - Do not change any existing assertion.

- [ ] **Step 7: Verify, then prove the `/tree` test works**

Run: `pnpm check`
Expected: PASS, 38 files and 1089 tests.

Temporarily remove `clear()` from `session_tree` and run `pnpm vitest run tests/index.test.ts`.
Expected: FAIL with `expected '$0.0100' to contain '$0.0300'`. Restore the line.

- [ ] **Step 8: Add to the top of `CHANGELOG.md`, below the intro**

```markdown
## Unreleased

### Fixed

- Long sessions no longer use more CPU as they grow: session totals and context usage are recalculated only when the session or model changes, not on every redraw.
- Session tokens and cost now include usage recorded outside messages, such as cache warming and `pi.appendUsage()`.

### Changed

- **Breaking:** Node.js `^24.24.0 || >=26.15.1` is now required, so that both supported lines include current security patches.
- Developed and tested against Pi 1.12. Pi 1.5.2 is still the minimum version.
```

- [ ] **Step 9: Commit, then run the release checks** (`verify:pack` rejects untracked files)

```bash
git add src tests CHANGELOG.md
git commit -m "perf: cache session stats between redraws"
pnpm release:check
npx -y -p node@24.24.0 -c 'node -v && pnpm check'
```

Expected: `release:check` passes, including "Package contents verified" and "Package install verified". The second command prints `v24.24.0` and passes with 1089 tests.

### Task 4: Check it in a real session

**Files:** none

- [ ] **Step 1: Prepare.** Copy a session with more than 1,000 entries to `/tmp/pi-status-check.jsonl`. Never use the original. Check out `bd3746c` in a temporary directory and run `pnpm install` there. Pick a model from a provider built into Pi, because `-ne` also turns off provider extensions. Ask the user before sending prompts, because this uses their model quota.

- [ ] **Step 2: Compare.** Run Pi three times from this repo on a fresh copy, sending the same prompt for a long text answer (about 30 seconds of streaming):
  - before: `pi -ne -e <checkout of bd3746c>/src/index.ts --session /tmp/pi-status-check.jsonl`
  - after: `pi -ne -e ./src/index.ts --session /tmp/pi-status-check.jsonl`
  - without: `pi -ne --session /tmp/pi-status-check.jsonl`

  While text streams, read `ps -o time= -p <pid>` twice, 20 seconds apart. CPU % is the difference divided by 20.
  Expected: "after" is clearly below "before" and within about 3 points of "without".

- [ ] **Step 3: Check the display.** Totals increase after a reply, the context percentage changes after a model switch, and `/tree` to an earlier entry shows sensible values. Repeat with the sidebar on.

- [ ] **Step 4: Report the three CPU figures and clean up** `/tmp/pi-status-check.jsonl` and the `bd3746c` checkout.
