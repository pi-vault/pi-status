# Session stats cache and Pi 1.12 update: design

Status: approach approved 2026-12-31. The `usage` entry fix was added after approval, from the requested Pi source review.

## Why

Long Pi sessions cost more CPU as they grow. On every redraw, `currentFooterInput()` in `src/index.ts` calls `getContextUsage()` and `getEntries()`, then sums every entry again. The sidebar and the dashboard preview share that path.

Measured while streaming at 80 tokens/s, as a share of one core:

| Session | With pi-status | Without | Prototype cache |
|---|---|---|---|
| 1,714 entries | 22–23% | 14–16% | 15–17% |
| Same, with 4 subagents | 38% | 25% | 27% |

## Goals

- Redrawing an unchanged session does not scan it.
- Dev dependencies are current, and the code matches the Pi 1.12 API.
- Session totals count the same entry types as Pi's own footer.

## Non-goals

Redraw frequency, subagent widgets, MCP servers, new segments (billing label, routed model), and publishing a release.

## Constraints

- Pi 1.5.2 stays the minimum supported version. The runtime APIs used here exist in 1.5.2.
- Displayed values stay the same, except that totals now include `usage` entries.

## Approaches

1. **Cache by session position (chosen).** Small, and Pi's own footer does the same (`packages/coding-agent/src/modes/interactive/components/footer.ts`).
2. **Limit redraws.** The footer lags, and each redraw still slows as the session grows.
3. **Running totals from events.** Can drift after compaction or branching.

## Design

### Cache

New `src/core/session-stats.ts` holds one cached result: context usage, session metrics and branch entry count (used by the sidebar).

It recomputes when any of these change: session manager object, session ID, leaf ID, model object, model context window. Under a virtual model, it also recomputes when the context window of the model that answered last changes, because Pi uses that model's limits. `session_start` and `session_tree` also clear it.

The `session_tree` clear is required. Entries are append-only and each append moves the leaf, but `/tree` can return to an earlier leaf after entries were added elsewhere. Pi also compares `getEntryCount()`, which `ReadonlySessionManager` does not expose to extensions.

A read that throws is not cached. Timers, git state, idle state, usage limits and extension statuses stay live.

### `usage` entries

Pi stores cache warming and `pi.appendUsage()` costs as `type: "usage"` entries. Pi's footer counts them; pi-status skips them, so its tokens and cost are too low when they exist. They will be added to the totals. They do not affect the latest cache-hit percentage, as in Pi.

### Dependencies

Rule: use the latest release if it is at least 48 hours old, otherwise the second latest. Checked 2026-12-31 16:52 UTC; every latest release qualifies.

| Package | From | To | Age |
|---|---|---|---|
| `@biomejs/biome` | 2.6.7 | 2.6.12 | 8 days |
| `@earendil-works/pi-coding-agent` | 1.5.2 | 1.12.0 | 5 days |
| `@earendil-works/pi-tui` | 1.5.2 | 1.12.0 | 5 days |
| `@types/node` | 26.6.6 | 26.6.12 | 21 days |
| `typescript` | 7.0.2 | 7.1.2 | 13 days |
| `vitest` | 5.1.0 | 5.1.2 | 36 days |
| `@pi-vault/pi-usage` | 0.7.1 | 0.7.1 | already latest |
| Node.js (CI tests) | 24 | 24.24.0 and 26.15.1 (both LTS) | 24 and 14 days |
| Node.js (release build) | 24 | 26.15.1 (LTS) | 14 days |
| Node.js (`engines.node`) | `>=24.15.0` | `^24.24.0 \|\| >=26.15.1` | 24 and 14 days |

Each supported LTS line requires its patched release, 24.24.0 or 26.15.1, by the owner's decision, so that users run a release with current security patches. Node 24 stays supported; Node 25 does not. npm only warns about an unsupported Node version unless `engine-strict` is set, so this is a declared requirement, not a runtime block.

### Pi API review

Reviewed `/Users/lanh/Developer/pi-packages/pi` at `b128625880` (69 commits after v1.12.0).

| Area | Result |
|---|---|
| `Component.render()` returns `readonly string[]` since 1.6 | Update types in `split-pane.ts` and its test. The code already copies lines instead of editing them |
| `usage` session entries | Count them (above) |
| Private `layoutRoot` field used by `fullscreen-layout.ts` | Still present; no change |
| Extension loader path in `verify-install.mjs` | Still valid; no change |
| Deprecated APIs | None used |

## Success criteria

- Tests prove one scan across repeated renders, and a fresh scan for each trigger above.
- `pnpm release:check` passes.
- In a real long session, CPU while streaming is close to running without pi-status.
