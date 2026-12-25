---
'@durability/tenet': patch
---

Fix `tenet --migrations` reporting Node.js built-ins such as `assert` and `fs/promises` as missing packages when imported without the `node:` prefix.
