← [Back to plugin CLAUDE.md](../CLAUDE.md)

# Roadmap — future enhancements + shipped log

## Near-term

- Holiday awareness (bundled annual JSON per exchange, refreshed yearly)
- System appearance (light/dark) auto-adjust of themes
- Copy Time / Copy segments keyboard shortcuts (requires global event tap for LSUIElement)
- Per-app output level for noisy apps (2026-11-29, owner request context: turn one app down instead of the whole Mac). Feasible with a Core Audio process tap per app (`CATapMutedWhenTapped` + private aggregate + scaling IOProc, macOS 14.2+; bundle-ID restore on macOS 26); the clock already holds the System Audio Recording permission. Research, costs and sources: [overlay-indicators.md](./overlay-indicators.md) § Output mute and level.

## Tier-3

- Multi-market rotation mode (cycle 2–3 favorites every 10 s)
- User-definable theme bundles (pick fg/bg/alpha via menu)
- Settings export/import (JSON, for sync across machines)
- Launchd login-item for autostart

## Already shipped in v4 (moved out of "future")

- ~~Per-segment themes (LocalTheme / ActiveTheme / NextTheme)~~ — iter-14
- ~~Profile system with bundled starters~~ — iter-17
- ~~Segment-scoped right-click menus~~ — iter-15
- ~~Regional TZ abbreviations (PDT / BST / CEST / JST / AEDT) + UTC offset~~ — iter-37/38
- ~~Inline UTC reference on LOCAL~~ — iter-39
- ~~Sun/moon day-night glyph~~ — iter-42
- ~~Progress-bar running head~~ — iter-43
- ~~Urgency color tiers on ACTIVE + NEXT countdowns~~ — iter-44/45
