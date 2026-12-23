# PLAN: server and index lifecycle races, excerpt fences (qmd-vault-search)

> Branch: `fix/server-lifecycle-races` (from `main`) · Date: 2026-12-23 · Status: Implemented. All local checks and the full `test:e2e` pass (Linux).
>
> Also checked in throwaway vaults (Obsidian 1.15.1, plain Linux) with a stand-in qmd: 11 of 11 lifecycle cases pass. The old code fails two: it started a server during a purge, and left one running when disabled right after enabling. Still open: the process counts by hand with the real qmd, above all on Flatpak. Do these before a release.
>
> The finished QA audit plan is preserved in git history.

## Summary

| # | Problem | Severity | Evidence |
|---|---|---|---|
| 1 | Disabling the plugin at the wrong moment can leave a qmd process running | Medium | Reproduced in Obsidian |
| 2 | Server operations can overlap: the server can start during a purge, and rarely two can run | Low | Purge case reproduced in Obsidian, two servers in unit tests |
| 3 | A line such as ` ```code``` ` breaks a search excerpt | Low | Reproduced in unit tests |
| 4 | A failed E2E run is not retried | Low: CI only | Run history |

1 and 2 depend on timing. Both are now reproduced in unit tests with fake processes (including case B), and the main cases in Obsidian with a stand-in qmd.

## Findings

### 1. Work continues after unload (`src/main.ts:159-182`, `src/qmd/indexer.ts:101-105`, `:149-214`)

**Exists:** yes, from reading. `onunload` calls `indexer.abort()` and `server.stop()`, but neither is final.

- **After the index jobs:** `execute()` calls `server.restart()` when `state !== 'stopped'`. During unload the state is still `ready`, because `stop()` sets `stopped` only at its end. The server is started again.
- **Restart in progress:** unloading while `restart()` waits in its `stop()` lets its `start()` run afterwards.
- **Between two jobs:** `stream()` clears `this.child` when a job ends, and `await this.runner.spawn(...)` runs before the next child is stored. An `abort()` in that gap kills nothing, and `execute()` never checks `aborted` before `embed`.
- **Startup:** `main.start()` awaits `runner.verify()` and then calls `server.start()` and `indexer.schedule()` without checking that the plugin is still loaded.
- `execute()` also resets `aborted = false`, so a late `run()` cancels the abort.

**Effect:** a process survives until Obsidian quits, or longer. Outside Flatpak, the orphan check cleans up a recorded server at the next launch. In Flatpak no process ID is recorded; `--watch-bus` ends the server only when Obsidian exits.

### 2. Server operations are not serialized (`src/qmd/server.ts:122-159`, `src/qmd/indexer.ts:132-147`)

**Case A, the server starts during a purge.** `executePurge` stops the server, runs `qmd cleanup` and starts the server again, as three separate steps. The state is `stopped` during the cleanup, so any `start()` launches a server then. The index check in the settings tab does that (`settings.ts:230`), and so does **Restart qmd server**. The cleanup ends with VACUUM, and the code comment says the server must be off while it runs. The effect on the cleanup is unknown: it may only wait, or it may fail.

**Case B, two servers run.** Rare. Two `restart()` calls must overlap, for example the command during the restart that follows an index refresh, and the old server must free its port *before* its launcher exits. A comment in `stop()` describes the opposite order as normal; in that order both calls wait for the port and then share one launch.

1. The second `stop()` finds `child` already cleared, sees the port free and finishes first. Its `start()` launches server X.
2. The first `stop()` is still waiting for the old launcher. When it continues, it calls `save(null)`, which can erase X's record. It then waits for X's launch, sees X healthy on the port, gives up and sets `stopped`.
3. The first `start()` launches server Y on the next port. With X's record gone, `reapOrphanedServer()` does not find X. If the record survived, X is killed instead and nothing leaks. In Flatpak there is never a record.
4. `this.child` points to Y. Nothing refers to X, so disabling the plugin does not stop it.

**Not a live bug:** `start()` during a `stop()` returns early, because the state is still `ready`. That could leave the server stopped, but today every `stop()` outside unload is followed by a `start()` from the same caller. The queue below removes this trap too.

### 3. Excerpts read inline code as a fence (`src/ui/snippet.ts:32`, `:91`)

**Exists:** yes, from reading; not run for this plugin.

**Cause:** both patterns check only the start of the line. In CommonMark the info string of a backtick fence cannot contain a backtick, so this line is a paragraph with inline code, and Obsidian renders it that way. Tilde fences have no such rule. Native TikZ already handles this in `src/shared/scan.ts`.

**Effect:**

- `findBlocks` treats the text up to the next bare fence as code, so the excerpt can start or end in the wrong place, and display math there is not kept whole.
- `tidy` removes everything after the backticks. ` ```code``` ` becomes a bare ` ``` `, which opens a code block that swallows the rest of the excerpt.

### 4. A failed E2E run is not retried (`.github/workflows/check-new-obsidian.yml:23-39`)

**Exists:** yes, seen in run history. QMD's dispatched E2E run failed on 2026-12-03 and the next dispatch was on 2026-12-10, for a later version update. The workflow file is byte-identical in all seven plugin repos.

**Cause:** the daily job asks for the last successful run of `GITHUB_WORKFLOW_REF`, which is the check workflow itself. That run succeeds as soon as it dispatches E2E, whatever E2E then does. The next day it looks as if the new Obsidian version was already tested.

**Current state:** in the 2026-12-22 run only the macOS desktop job did not pass. GitHub cancelled it because no hosted macOS runner was available. That is not evidence of a macOS bug, but macOS is untested for that Obsidian update.

**Fix:** compare against E2E itself.

1. Fetch recent `e2e.yml` runs with `branch: 'main'`, and keep those created after `lastObsidianUpdateTime` (with the existing 15-minute margin).
2. Any run succeeded: log and stop.
3. Any run is queued or in progress: log and stop.
4. Three or more runs failed: log and stop, so a real incompatibility does not send a failure email every day forever.
5. Otherwise dispatch `e2e.yml` on `main`.

Keep `permissions: actions: write`; it already covers reading runs. Keep the timestamp validation.

**Not changed:** the `check` job in `e2e.yml` crashes with `KeyError: 'abandoned'` on such a run, inside the third-party `alls-green` action. The run is red either way, which is correct.

**Verify:** after merging, start the check by hand (it now has a `workflow_dispatch` trigger) and read its log. The workflow only runs from `main`, so it cannot be fully checked on this branch. Apply the same file to all seven repos so they stay identical.

## Fix design

### A. One queue for server operations

```ts
private queue: Promise<void> = Promise.resolve();
private generation = 0;
private disposed = false;

private enqueue(op: () => Promise<void>): Promise<void> {
	const next = this.queue.then(op);
	this.queue = next.catch(() => undefined);
	return next;
}
```

- `start()` captures `generation` and queues `doStart(generation)`. It does nothing when disposed, when the generation is old, or when the server is ready.
- `stop()` first calls `interrupt()`, synchronously, then queues `doStop(child)`.
- `restart()` calls `interrupt()`, then queues one operation that runs `doStop(child)` and `doStart()` with the new generation.
- New `whileStopped(job)`: one queued operation that stops the server, runs the job, and starts the server again if it was on. `executePurge` uses it, so a `start()` or `restart()` during the cleanup waits its turn.
- `interrupt()` increments `generation`, clears the restart timer, sends SIGINT to the current child **and returns that child**. `onExit` clears `this.child` when the launcher exits, so `doStop()` needs this handle to still send SIGKILL to the process group.
- A launch in progress then ends within one poll instead of holding the queue for up to 30 seconds.
- `wanted` is what was last asked for: `start()` and `restart()` set it at once, `stop()` and `dispose()` clear it, `whileStopped()` leaves it alone. (Corrected: with `wanted` set only in `doStart()` and cleared in `interrupt()`, a purge right after a restart would have left the server off for good.)
- A failed launch also increments `generation`, so starts queued during it share its outcome instead of launching again, as `launching` did.
- `stop()` clears the saved record only when it belongs to the process it stopped. Otherwise it erased the record of an orphan, or the one a reloaded plugin had just written.
- `launching` is no longer needed.
- The automatic restart in `onExit` keeps calling `start()`, and `autoRestarts` keeps its limit.

`doStop()`, `doStart()` and a `whileStopped` job must never await the public methods, or the queue waits for itself.

### B. Make unload final

- **Server:** add `dispose()`, which sets `disposed = true` and returns `stop()`. Use it in `onunload` and in the `quit` handler. Every launch loop and `spawnOn`, after its `await`, checks `disposed`, the generation and `wanted`, and kills a child that arrived too late.
- **Indexer:** `abort()` becomes permanent. Remove `this.aborted = false`; only `onunload` calls `abort()`.
  - `run()`, `purge()` and `schedule()` return at once when aborted.
  - `stream()` checks before spawning. After the `await` it checks again, and kills the new child and throws if aborted.
  - `execute()` checks after each job, before `server.restart()` and before saving settings.
- **Main:** after `await runner.verify()`, `start()` returns if the plugin was unloaded. The same goes for `onload()` after it has read the settings, and for a late `onLayoutReady`. `onunload` also cancels the pending `reconfigure`.
- **Runner** (found while implementing): `models.stop()` had the same gap before `qmd pull` was spawned, and a deep search in an open modal was not stopped at all. `QmdRunner.dispose()` stops every running `exec()` and refuses later spawns. `exec()` also honours an abort that came while its spawn was pending.

Keep the documented process rules: SIGINT to the group first, never SIGTERM, never `pkill`, never adopt a foreign server.

### C. Fence rule in excerpts

Add the lookahead `(?!.*`)` after the backtick run in each existing pattern, and keep the rest of each one:

```ts
/^(`{3,}(?!.*`)|~{3,})/                  // findBlocks
/^(\s*(?:`{3,}(?!.*`)|~{3,})).*$/        // tidy: still strips the language
```

`tidy` then leaves an inline-code line unchanged.

## Order of work

1. `[x]` Tests that fail for each unload gap, case A and case B.
2. `[x]` A: the queue.
3. `[x]` B: final unload.
4. `[x]` C: excerpts, with tests.
5. `[x]` Update the server and indexer notes in `AGENTS.md`.
6. `[x]` CI workflow. Its decisions were tested against simulated runs; check its log after merging.

## Tests to add

- New `test/server.test.ts`, with a fake runner whose children are event emitters and a fake health check:
  - `start()` during `stop()` ends `ready`;
  - `start()` during `whileStopped(job)` launches nothing until the job has ended;
  - `stop()` still sends SIGKILL to the group when the launcher exits first;
  - two overlapping `restart()` calls leave exactly one live child;
  - `stop()` during a launch ends `stopped`, with no live child;
  - `dispose()` during `restart()`, and `start()` after `dispose()`, launch nothing;
  - the automatic restart limit still holds.
- New `test/indexer.test.ts`: abort during `update`, in the gap before `embed`, while `spawn` is pending, and before the restart. In each case no child is left and the server is not restarted.
- New `test/snippet.test.ts`: `buildExcerpt` with an inline-code line before, at and after the match; a real fence; a tilde fence.

## Verification

- `npm run lint` (0 errors, 0 warnings, no `eslint-disable`), `npm test`, `npm run build`, `npm run check:mobile`
- `npm run test:e2e:fast`
- By hand, on Flatpak and plain Linux: count `qmd.js mcp --http` processes after a reload, a restart, two quick restarts, disabling during an index refresh, and disabling right after enabling. Expect one while enabled and none after disabling.

## Risks

- This is the most delicate change in the seven repos. Process handling differs between Flatpak, plain Linux and macOS, and the macOS lookup is already marked untested. Ship A and B in their own release, separate from C.
- A queued operation that never settles would block all later ones. Every wait inside `doStop()` and `doStart()` must keep its time limit. The purge job has none, so `abort()` must always kill it.
