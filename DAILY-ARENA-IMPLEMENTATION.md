# AXYON Daily Arena implementation

## Included
- Native WhatsApp polls created through Baileys `sendMessage({ poll })`.
- Manual group command: `!arena` for a random matchup and `!arena Gojo vs Goku` for a custom matchup. Manual creation and early closure require the AXYON owner or a WhatsApp group admin.
- `!arena status`, `!arena end`, `!arena history`, and `!arena leaderboard`.
- Poll updates aggregated through Baileys `getAggregateVotesInPollMessage` when that export and the poll creation message are available.
- Persistent PostgreSQL poll records, current votes, and per-group voter participation counts.
- Dashboard group selection for automatic Daily Arena posts, Nigeria-time schedule, duration, pin attempt, and AI analysis toggle.
- Automatic scheduling only for selected active registered groups. Manual polls are independent of the automatic-group selection.
- Attempts to pin the poll for 24 hours; if WhatsApp rejects pinning, the poll still sends.
- Deadline result announcements and AI matchup analysis. When `SERPAPI_API_KEY` is configured, the module searches for matchup evidence and Death Battle references and passes source snippets to the AI. It does not invent external poll percentages. Without search results, the final analysis says research was unavailable.

## Commands
- `!arena`
- `!arena <character A> vs <character B>`
- `!arena status`
- `!arena end`
- `!arena history`
- `!arena leaderboard`

Manual poll creation and early closure require an AXYON owner or WhatsApp group admin. Daily Arena commands are available before `!arise`.

## Important WhatsApp limitation
WhatsApp's native poll message does not expose a dependable expiration setting through the standard Baileys send-message API. AXYON records the close time, stops counting updates after that deadline, and posts the final result; the original WhatsApp poll may still accept taps after the deadline. Pinning is attempted and depends on the connected account's group permissions and server support.

## Carousel status
The uploaded project pins upstream `@whiskeysockets/baileys` 7.0.1. Research found carousel send examples in third-party Baileys forks, not a verified upstream 7.0.1 API. This patch deliberately does not replace the working upstream dependency with a fork or send an unverified raw protocol payload. The native carousel and `!cards` carousel remain a separate compatibility task.

## Environment
- `DATABASE_URL` is required (already used by AXYON).
- `GROQ_API_KEY` or another configured AI provider is used by the existing AI module.
- `SERPAPI_API_KEY` enables external search for matchup research and Death Battle references. Without it, AXYON must not claim it checked the internet.
- Schedule timezone defaults to `Africa/Lagos`; it can be changed with `AXYON_ARENA_TIMEZONE`.
