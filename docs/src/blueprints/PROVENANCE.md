# Durability blueprints

Thomas Ankcorn explicitly gave permission to copy and adapt his visualizations for local use in the Durability documentation. Source: [Durability Blueprints, revision 2cc886f81c3d50aabe31ced753882ad75ddd5ba1](https://github.com/Ankcorn/durability-blueprints/tree/2cc886f81c3d50aabe31ced753882ad75ddd5ba1) · [original gallery](https://durability-blueprints.ankcorn.dev/).

No general license or separate notice was found at that revision. This permission concerns Thomas’s blueprints in these docs, not unrelated assets or other uses. No third-party fonts, icons, gallery assets, social images, tooling or dependencies were imported.

- **Thomas’s drawings, adapted here:** `upstream/*.html` contains the SVG definitions, plate controls, styles and simulation from each corresponding page (01–09: operations, scheduler, fanout, log, routing, socket, outbox, topology and semaphore; 10: tiered cache, a transform). The surrounding site, prose and TypeScript example panels are omitted. The local pages link to the maintained guides instead.
- **Shared upstream code:** `../../public/blueprints/vendor/{styles.css,site.js}` supplies the drafting styles, clock, playback, animation and mobile controls. Local changes remove gallery thumbnails, their simulation code and obsolete controls, drop snippet features, reinitialize functions on reset without evaluating strings, support sandboxed navigation and handle unavailable storage. Keep this runtime out of the docs window: it overrides timing methods.
- **New drawings by the Durability docs team:** `Alarms.astro` and `../../public/blueprints/alarms.js` implement 11 (striking clock). `Drawing.astro`, `scenarios.ts` and `../../public/blueprints/scenes.js` implement 12–15 (client, schedule, tracker and semaphore queue) using the shared design and controls.

## Maintaining the adaptations

Use `../pages/blueprints/[slug].astro` for the standalone shell. When updating the drawings, preserve the local scenario corrections and assumptions in `catalog.ts`. Compare them against the source and tests under `packages/durability/src/` (unless noted):

| Figure | Check on update                                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01     | `operations/index.ts`, `scheduler/index.ts` and `storage.ts`: claim attempts before invocation; eviction is not a recorded failure. Timeout retries require opt-in.                    |
| 02     | `scheduler/index.ts`, `fanout/index.ts`: alarm floor vs. memory timer, handoff, engine backoff and permits per target.                                                                 |
| 03     | `fanout/index.ts`: deduplication ends with the manifest. Exhaustion is internal, not a public deadLetter argument.                                                                     |
| 04     | `log/index.ts`: separate batch IDs for out-of-order ACKs, exclusive cursor, cold write followed by one transaction for locator and trim.                                               |
| 05     | `routing/client.ts`, `routing/load.ts`: independent draws, observation expiry, cooldown and idle conditions. Four tracks are an illustration, not a library cap.                       |
| 06     | `socket/index.ts`, `socket/client.ts`: runtime auto-response, persistence before broadcast, replay before subscribed, application resync.                                              |
| 07     | `outbox/index.ts`: local generation checks do not substitute for a receiver version check.                                                                                             |
| 08     | `topology/index.ts`, `topology/client.ts`: publication repair window and coordinator-scoped cache comparisons.                                                                         |
| 09     | `semaphore/server.ts`: capacity constraints, claim confirmation, unclaimed expiry and per-grant release counts.                                                                        |
| 10     | `packages/transforms/src/cache/{storage-tier,worker-cache-tier,plan}.ts` and `packages/transforms/tests/cache*.ts`: strict age boundaries, singleflight scope and direct RPC fallback. |

These animations illustrate selected paths with compressed time, not executable models of the library. The browser tests use only the local build.
