# Durability blueprints

Thomas Ankcorn explicitly gave permission to copy and adapt his visualizations for local use in the Durability documentation. Source: [Durability Blueprints, revision 2cc886f81c3d50aabe31ced753882ad75ddd5ba1](https://github.com/Ankcorn/durability-blueprints/tree/2cc886f81c3d50aabe31ced753882ad75ddd5ba1) · [original gallery](https://durability-blueprints.ankcorn.dev/).

No general license or separate notice was found at that revision. This permission concerns Thomas’s blueprints in these docs, not unrelated assets or other uses. No third-party fonts, icons, gallery assets, social images, tooling or dependencies were imported.

- **Thomas’s drawings, adapted here:** `upstream/*.html` contains the SVG definitions, plate controls, styles and simulation from each corresponding page (08: topology; 10: tiered cache, a transform). `routing/` reuses Thomas’s platter artwork for figure 05 with new controls, annotations and playback. The surrounding site, prose and TypeScript example panels are omitted. The local pages link to the maintained guides instead.
- **Shared upstream code:** `../../public/blueprints/vendor/styles.css` and the TypeScript adaptations `site.ts` and `capsules.ts` supply the drafting styles, clock, playback, animation and mobile controls. Local changes remove gallery thumbnails, their simulation code and obsolete controls, drop snippet features, reinitialize functions on reset without evaluating strings, support sandboxed navigation and handle unavailable storage. Keep this runtime out of the docs window: it overrides timing methods.
- **New drawings by the Durability docs team:** `operations/` implements figure 01 as two hydraulic drawings: memoization across retries and concurrent calls on a shared scheduler. Operations uses its own playback timeline with the shared theme, navigation and expansion controls. `scheduler/` implements figure 02, connecting two Operations circuits and the striking clock to a common steam supply. `fanout/` implements figure 03 as a pneumatic station with separate return lines and a steam-powered retry. `log/` implements figure 04 as a microfilm archive with two independent readers. `socket/` and `client/` show replay on a radio transmitter (06) and pending calls inside its receiver (12). `outbox/` uses a steam-powered seal press (07). `schedule/` releases marbles from a clock escapement (13). `semaphore/` shows the same permit pool from the holder (09) and a client queue (15). These instruments share drawing parts and playback in `instruments/`. `Clock.astro` is shared with figure 11 (`Alarms.astro` and `alarms.ts`). `Tracker.astro` and `tracker.ts` implement the observation scenarios (14).

## Maintaining the adaptations

Use `../pages/blueprints/[slug].astro` for the standalone shell. When updating the drawings, preserve the local scenario corrections and assumptions in `catalog.ts`. Compare them against the source and tests under `packages/durability/src/` (unless noted):

| Figure | Check on update                                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01     | `operations/index.ts`, `scheduler/index.ts` and `storage.ts`: claim attempts before invocation; eviction is not a recorded failure. Memo storage is per call.                          |
| 02     | `scheduler/index.ts`: one alarm and FIFO permits per object. The three jobs are due together; only available permits can start work.                                                   |
| 03     | `fanout/index.ts`: atomic acceptance, independent target attempts, active deduplication until the last target settles.                                                                 |
| 04     | `log/index.ts`: ordered append, non-destructive reads, independent next offsets and monotonic commits. No automatic retention.                                                         |
| 05     | `routing/client.ts`, `routing/load.ts`: independent draws, observation expiry, cooldown and idle conditions. Three tracks are an illustration, not a library cap.                      |
| 06     | `socket/index.ts`, `socket/client.ts`: per-channel sequence and retention, persistence before broadcast, ordered replay or resync.                                                     |
| 07     | `outbox/index.ts`: local generation checks do not substitute for a receiver version check.                                                                                             |
| 12     | `socket/client.ts`: a disconnect rejects sent calls, unsent calls can wait for reconnection until timeout.                                                                             |
| 08     | `topology/index.ts`, `topology/client.ts`: publication repair window and coordinator-scoped cache comparisons.                                                                         |
| 13     | `schedule/index.ts`: missed ticks collapse to the earliest scheduled time. Run slots are separate from Scheduler permits, and outcome retries never repeat a run.                      |
| 09, 15 | `semaphore/{server,queue,store}.ts`: allocate by oldest demand within a round. Check claim confirmation, unclaimed expiry, cumulative reports per grant and release reconciliation.    |
| 10     | `packages/transforms/src/cache/{storage-tier,worker-cache-tier,plan}.ts` and `packages/transforms/tests/cache*.ts`: strict age boundaries, singleflight scope and direct RPC fallback. |

These animations illustrate selected paths with compressed time, not executable models of the library. The browser tests use only the local build.
