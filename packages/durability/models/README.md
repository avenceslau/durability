# Semaphore capacity check

Run the bounded check from the repository root with Node.js 22.19 or later:

```sh
npx --yes tla@0.0.22 -frame -noTE packages/durability/models/semaphore-capacity.tla.ts
```

The model imports the holder's grant and lease capacity functions. It starts after reports and grant reclamation, with 0–3 outstanding grants and 0–3 unreleased lease permits. Their previous limit may have been higher. One round receives demand for 1–3 permits. Each resolved budget ranges from 0 to 3; strict mode shares a single cap, while under and over modes split the effective ceiling. An eligible lease client can use the full remaining lease capacity.

The check allows inherited excess but forbids increasing it, enforces each allocation's own budget, and checks that the holder uses available room rather than refusing everything. It does not model policy resolution, message delivery, group limits, persistence, or liveness. The semaphore tests exercise the holder and protocol separately.
