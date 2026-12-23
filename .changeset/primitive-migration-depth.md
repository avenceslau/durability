---
'durability': patch
---

Allow built-in primitives to roll back any number of migrations using their stored `down` scripts. Application migrations and custom primitives still reject more than two unknown migrations. Older releases retain their original limit when used as rollback targets.
