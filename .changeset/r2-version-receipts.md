---
'durability': minor
---

Allow immutable custom metadata on R2 multipart setup and save the object version in completion receipts. Previously committed receipts omit the version. Rolling back the SQLite migration drops stored metadata and versions.
