---
'@durability/tenet': patch
---

Compare types by the values they accept, as `tsc --strict` does. Tenet no longer reports unions that accept more, optional result fields, results from methods that returned `void`, inferred results whose declarations are missing from one checkout, or types that moved to an alias, interface, enum, generic or utility type. It now reports optional properties that were renamed, such as `{ limit?: number }` to `{ max?: number }`, and breaks it missed inside intersections, tuples, index signatures, rest parameters, and types reached through namespace imports, `export *` or inferred results.
