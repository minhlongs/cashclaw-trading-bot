// default open-next.config.ts file created by @opennextjs/cloudflare
// R2 incremental cache removed 2026-12-14: CashClaw has zero ISR/unstable_cache usage
// (verified: no `export const revalidate`, no `unstable_cache` in src/), and the account
// has R2 disabled. Falls back to @opennextjs/cloudflare's built-in default cache.
// See docs/governance/cashclaw-metal-kit-plan.md (issue #88).
import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});