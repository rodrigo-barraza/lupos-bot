# Lupos — Discord Bot

AI-powered Discord bot for a gaming community server. Generates context-aware responses and images via the Prism AI gateway, features simulated personality traits (mood, hunger, energy) that influence chat behavior, handles community management (roles, moderation, account guard), plays media in voice channels, and archives all Discord media to MinIO.

**Port:** `1337` · **Runtime:** Node.js (TypeScript) · **Framework:** Express 5 · **DB:** MongoDB · **Storage:** MinIO (S3-compat) · **Process Manager:** PM2

## Features

- **Context-Aware AI Responses** — Generates personalized responses via the Prism gateway with full conversation history context
- **Image Generation & Vision** — Creates images from prompts and analyzes uploaded images
- **Simulated Personality** — Dynamic traits (mood, hunger, thirst, energy, sickness, alcohol, bathroom) influence chat tone and behavior
- **Community Management** — Role assignment, content moderation/censoring, account guard (new account detection), and active chatter tracking
- **Slash Commands** — Death roll gambling, beat up, shock, roll, guess who, word cloud, heatmap, leaderboard, and mentions
- **Voice & Media** — Joins voice channels, plays YouTube audio, and TTS via @discordjs/voice
- **Media Archival** — Archives all Discord media (attachments, avatars, banners) to MinIO with MongoDB metadata tracking
- **Scheduled Jobs** — Birthday announcements, activity-based role assignment, server icon rotation, random member tagging, permanent timeout enforcement, agent reminder delivery
- **Agent Discord Actions** — Through tools-service, the agent can post native polls, start threads, schedule reminders (for the person it is answering, or pinging one other member they name), change its own nickname and keep one message pinned per server — always in the conversation's channel, except that a new pin, or taking the pin down, removes its earlier one from whichever channel the asker can see it in, never anybody else's — for the person it is answering, behind their permissions, per-channel/guild caps and the slur filter (`/guild/poll`, `/guild/thread`, `/guild/reminders`, `/guild/nickname`, `/guild/pin`, `/guild/unpin`)
- **Web Scraping** — URL content extraction via Puppeteer for AI context enrichment

## Architecture

```
lupos-bot/
├── api/                    # Express route handlers (vending webhooks)
│   └── services/
├── arrays/                 # Static data (birthdays, channels, roles, users)
├── commands/               # Discord slash commands
│   └── utility/            # Game commands (deathroll, guesswho, wordcloud, heatmap, etc.)
├── constants/              # Domain constants (Clock Crew, games, messages, mood, guess who)
├── docs/                   # Design documents (agentic integration plan)
├── formatters/             # Styled console log formatting
├── images/                 # Static image assets (April Fools, etc.)
├── jobs/
│   ├── event-driven/       # Reaction-triggered event handlers
│   └── scheduled/          # Cron jobs (birthdays, roles, server icon, random tags, timeouts)
├── routes/                 # Express REST routes (guild API)
│   └── guild/              # The guild API's handlers, one module per subject
├── scripts/                # Migration, backfill and clean-up scripts
├── services/               # Core business logic
│   ├── discord/            # One module per part of a turn, an event or a scrape
│   ├── youtube/            # Jukebox panel, voice recording, audio mixing
│   └── WebHookService/     # Webhook event handlers
├── tests/                  # Vitest test suites
├── utils/                  # Shared utility helpers
├── voices/                 # Sample voice message assets
└── wrappers/               # Low-level client wrappers (Discord.js, MinIO)
```

### Service Layer

| Service | Purpose |
|---|---|
| `DiscordService` | Starts the bot and hands each Discord event to its module in `services/discord/` |
| `DiscordUtilityService` | Discord helper utilities — channel stats, member ops; scraping, extraction and reports live in `services/discord/` |
| `AIService` | AI proxy — text, image, vision, TTS, STT via Prism |
| `PrismService` | HTTP client for the Prism AI gateway |
| `MongoService` | MongoDB connection wrapper |
| `MessageService` | Message processing, history, and formatting |
| `MediaArchivalService` | Discord media archival to MinIO with metadata |
| `AccountGuardService` | New account detection and auto-kicking |
| `CensorService` | Content moderation and word filtering |
| `DiscordActionService` | Agent actions — polls, threads, own nickname — bound to the conversation (guards in `discord/AgentActionGuards`) |
| `RemindersService` | Agent reminders in the `Reminders` collection, delivered every 30 s by `RemindersJob` |
| `LuposPinService` | The one message the agent keeps pinned in a server, its slot in the `LuposPins` collection |
| `MoodService` | Simulated mood state machine |
| `HungerService` | Simulated hunger trait |
| `ThirstService` | Simulated thirst trait |
| `EnergyService` | Simulated energy trait |
| `SicknessService` | Simulated sickness trait |
| `AlcoholService` | Simulated alcohol trait |
| `BathroomService` | Simulated bathroom need trait |
| `CurrentService` | Current state/context tracking |
| `ScraperService` | Puppeteer-based web scraping |
| `StatService` | User/server statistics |
| `YapperService` | Top chatter ranking and role assignment |
| `YouTubeService` | YouTube audio streaming and transcripts |

### Slash Commands

| Command | Description |
|---|---|
| `/deathroll` | Death roll gambling game with leaderboard and stats |
| `/beatup` | Beat up another user (animated combat) |
| `/shock` | Shock another user |
| `/roll` | Simple dice roll |
| `/guesswho` | Guess who game with leaderboard |
| `/wordcloud` | Word cloud of what a member writes in the public channels |
| `/heatmap` | When a member writes in the public channels, by half hour and by month |
| `/leaderboard` | Who writes most in the public channels |
| `/mentions` | Who mentions a member the most in the public channels |

## Prerequisites

- **Node.js** v20+ (ES Modules)
- **Discord Bot Token** — with Message Content and Server Members privileged intents
- **MongoDB** — for tracking users, messages, and personality state. It must be a replica set (one member is enough) or a sharded cluster: gold, games and guesses are saved in transactions, which a standalone server does not have
- **MinIO** — for media archival (optional — graceful degradation)
- **Prism Service** — accessible on the local network for AI capabilities
- **Tools Service** — accessible on the local network for context pulling

## Tech Stack

| Dependency | Purpose |
|---|---|
| discord.js | Discord API interaction and gateway events |
| @discordjs/voice | Voice channel audio (music, TTS playback) |
| mongodb | Persistent storage (messages, users, state) |
| minio | S3-compatible media archival |
| puppeteer | Headless browser for web scraping |
| sharp / jimp | Image processing and manipulation |
| luxon | Date/time handling |
| play-dl / @distube/ytdl-core | YouTube audio streaming |
| express | Internal HTTP API for server data, settings and webhooks |
| @rodrigo-barraza/utilities-library | Shared ecosystem utility library |

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure secrets

```bash
cp secrets.example.ts secrets.ts
```

Edit `secrets.ts` with your Discord bot token, MongoDB URI, MinIO credentials, and Prism/Tools API URLs.

### 3. Start the bot

```bash
npm run dev        # Normal mode (messages)
```

### Operation Modes

```bash
npm run dev                    # Default — message processing mode
npm run clone:messages         # Clone/backfill message history
npm run rescrape:channels      # Re-scrape channel data (exits 1 when incomplete)
```

Additional modes available via `node src/boot.ts mode=<mode>`:
- `delete:duplicates` — Merge the copies of messages stored more than once, then build the unique index on their id
- `delete:newAccounts` — Remove flagged new accounts
- `purge:youngAccounts` — Purge accounts under age threshold
- `reports` — Generate server reports

A one-off mode that cannot reach the database and Discord within two minutes exits 1.

## Scripts

```bash
npm run dev                # Run Lupos (messages mode)
npm run lint               # Run oxlint (.oxlintrc.json)
npm run lint:fix           # Auto-fix lint issues
npm run format             # Format with Prettier
npm run format:check       # Check formatting
npm test                   # Run tests (Vitest)
npm run test:watch         # Run tests in watch mode
npm run deploy             # Deploy to production
npm run deploy:dry         # Validate deployment without deploying
npm run clone:messages     # Clone/backfill message history
npm run rescrape:channels  # Re-scrape channel data (exits 1 when incomplete)
```

## Ecosystem Dependencies

```
lupos-bot
├── prism-service (required) — AI gateway for chat, image gen, vision, TTS, STT
│                              (every call sends PRISM_SERVICE_API_SECRET as x-api-secret)
├── mongodb (required)       — Message storage, user tracking, personality state, gold (a replica set)
├── minio (optional)         — Media archival (avatars, attachments, banners)
├── tools-service (optional) — Context pulling, data enrichment
└── vault-service (optional) — Centralized secret management
```
