# AXYON Telegram artwork archive

AXYON can use the existing Telegram archive as its primary character-art source.
The image is downloaded from Telegram as a Buffer and passed to AXYON's existing
card renderer. No renderer files or rendering layout are changed.

## Render environment variables

- `AXYON_ARCHIVE_DATABASE_URL`: PostgreSQL connection string for the same
  archive database used by Tempest/Rimuru-WA. This is deliberately separate
  from AXYON's own `DATABASE_URL`.
- `TELEGRAM_CARD_ARCHIVE_BOT_TOKEN`: Telegram bot token belonging to the bot
  that uploaded the archive media. Telegram `file_id` values are bot-specific.
- `TELEGRAM_CARD_ARCHIVE_CHAT_ID`: numeric ID of the Telegram archive group.
- `SERPAPI_API_KEY`: keep the existing AXYON SerpApi key configured for fallback.

The archive database must contain Tempest's `shoob_cards` table with the
`archive_chat_id`, `telegram_file_id`, `telegram_media_type`, `source_url`,
`media_url`, `name`, `series`, and `tier` columns.

## Selection and reuse protection

AXYON selects a random image row from the configured archive chat. A separate
`axyon_artwork_claims` table is created in the archive database. The row is
reserved transactionally before download, so simultaneous spawns cannot pick
the same image. If retrieval, rendering, or card creation fails, the reservation
is released. Once AXYON has successfully created the card drop, the image stays
claimed and is not recycled automatically.

If the archive is exhausted, not configured, or temporarily unavailable, AXYON
continues through its original SerpApi/provider artwork resolution method.
