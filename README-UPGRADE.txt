AXYON — Baileys 7.0.1 upgrade
================================

Modified files:
- package.json
- package-lock.json
- src/auth-store.js
- scripts/patch-baileys-lid-session.js

The dependency is pinned to the official Baileys v7.0.1 GitHub release asset.
The lockfile records the release asset's SHA-256 digest.

The LID patch is version-locked to 7.0.1. It removes the forced recreation of
already-valid LID Signal sessions and fails closed if upstream changes the
expected source call.

Important:
- This patch does not prove group-message decryption is fixed in production.
- Back up existing WhatsApp auth/session data before deploying.
- Do not clear or relink the existing WhatsApp session as part of this upgrade.
