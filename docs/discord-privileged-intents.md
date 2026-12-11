# Discord privileged intents

Discord gates three gateway intents — **Server Members** (`GuildMembers`),
**Presence** (`GuildPresences`) and **Message Content** (`MessageContent`) —
behind a review once an app can be seen by more than 10,000 unique users
(the rule since 2026-06-10; it used to be 100 servers). Lupos is past it:
about 19,800 users across 7 servers, Whitemane Forever alone about 15,100.

## Status

- **2026-10-09, ~18:00 UTC:** the review request had not been submitted by
  the extended deadline, and Discord removed all three. It closed the
  session with 4014 ("Disallowed intent(s)"). discord.js never retries a
  4014, so Lupos heard nothing for eight hours while its process, HTTP API
  and jobs kept the container "healthy". The application flags read
  `18874368` (bits 21 and 24, none of the gateway bits).
- **Since `discord-intents-fallback`:** Lupos reads its application flags
  before every login and connects with only the intents they grant. **When
  Discord approves an intent, restart the container — no code change.** A
  4014 mid-session restarts the process; one at boot does not (a restart
  would get the same answer and burn the daily session budget). The
  heartbeat pages through the portal watchdog when the gateway has been
  down for five minutes, and `/health` shows `gatewayDownSince`.
- **2026-10-10, 03:44 UTC:** the fallback deployed (master `e128b41`); Lupos
  is back online without the three intents.
- **2026-10-14:** Server Members approved (flags `18890752`, bit 14) and
  picked up on a restart at 19:19 UTC. Presence and Message Content are
  still withheld.
- **2026-10-15:** the owner decided to request Message Content now. The
  texts are under "The Message Content request" below.
- **2026-12-11:** Message Content approved. The archive keeps metadata
  only from now on (who posted where and when, reactions, edits, the pin;
  no text, attachments, embeds or media copies): the request was answered
  "No" to storing API Data off-platform. Documents archived before keep
  what they hold. The media backfill (`/guild/backfill-media` and the
  clone mode's backfill) is gone, and `clone:messages` /
  `rescrape:channels` save metadata only. The withheld markers and Show
  Lupos stay as the fallback should the intent be withheld again; the
  laugh-only AutoMod rule removes itself while Lupos holds the intent.
- **Check what is granted:** `GET /applications/@me` with the bot token;
  in `flags`, bits 12/13 = Presence, 14/15 = Server Members, 18/19 =
  Message Content (the plain bit once approved through review, the
  `_LIMITED` one under the portal toggle). The boot log names any intent
  that is withheld.

## What each intent powers

| Intent | Powers | Without it |
| --- | --- | --- |
| Server Members | Join screening: accounts under four weeks old are kicked, a #politics mute is re-applied on rejoin, birthdays re-synced. Role-combination kick for new accounts. Onboarding completion: role-picker refresh, birthday DM prompt. #leavers log. Moderator sweeps (age purge, combo backfill, role revoke). Dashboard member list; the role jobs' view of who holds yapper / overreactor / birthday. | No join, update or leave events: no screening, onboarding prompt or leave log. Sweeps refuse at once. The dashboard serves cached members. An activity role may stay on a previous holder Lupos has not seen since boot. |
| Presence | Game roles from "now playing", Twitch live notifications and the streamer role in #streamers, `GameActivity` stats, presence lines in Lupos's prompt, dashboard status. | All of it stops quietly. |
| Message Content | Answering his name ("Lupos, …") and ping-off replies, ambient chime-ins, jukebox text commands, the `Messages` archive's content and media, deleted / edited message logs, the laugh-only rule, reaction highlights, other people's messages in his conversation context, conversation summaries. | Lupos still answers @-mentions, replies with the ping on, slash commands and buttons — Discord sends content for those, DMs and his own messages only. Other people's messages are blank, so his context is too. The archive stores metadata and marks new documents `contentWithheld: true` (the rescrape mode can fill them in once access is back); it never blanks content it already holds. The laugh-only rule runs through AutoMod instead: Lupos keeps a regex rule in each server with a listed member, whose alerts (in a hidden #lupos-automod) tell him which message to delete (`LaughOnlyAutoMod`; the rule is removed once Message Content is back). The message someone replies to is blank as well, gateway and REST alike, even when their reply @-mentions him: the last reply whose target he could read was on 2026-10-09 at 05:30 PDT. His prompt marks a blank message `content-withheld="true"` and tells him he can't see it, so he doesn't take it for an empty message. **Show Lupos** (right-click a message → Apps → Show Lupos) lends him that one message for a day, since Discord sends a message command its target in full (`LentMessages`, `commands/context/showLupos.ts`). If the person showing it had just asked him about it, he answers that ask again. |

## Replies of replies (2026-12-09)

The message Lupos answers brings its whole reply chain, not only the
message it replies to: in "@Lupos which time did they agree on?" replying
to "the later one works", which replies to "raid at 7 or 9?", both earlier
links are quoted, oldest first, nested in its `<replying-to>`. The walk
follows the chain through messages already in the window and then quotes
up to `REPLY_CHAIN_DEPTH` (4) links beyond the parent, each from the
window, the cache or one REST fetch (`ConversationExtractor.ts`
`earlierLinks`). Other messages in the window keep one level. Without
Message Content the links arrive withheld like every other message, so
this needs the intent back to read anything.

## What Message Content gives him now (2026-12-11)

The owner picked six things after Discord's approval:

- **Reactions in his context.** Every message in his window carries its reactions with counts (`😂 (5), 💀 (2)`), not only the one he answers, so he can tell which joke landed. A bribe still counts only on the message he answers (the persona's bribe rule says so).
- **No presence claims until Presence is granted.** `services/discord/PresenceVisibility.ts`: while the GuildPresences intent is missing, `/guild/user-profile` drops status, platforms, custom status and activities and says `presenceAvailable: false`; `/guild/members` and `/guild/voice-members` say the same, and the prompt's IDs block stops offering presence. Granted, everything comes back by itself at the next boot.
- **Pack Court.** "lupos settle this", "lupos thoughts?", "lupos verdict?" and the rest now count as addressing him (`Addressee.ts`), and Prism's Pack Court rules have him read the exchange, name the sides by their real words, rule, sentence, and optionally fine or reward gold, open a poll or move the fight to a thread.
- **Remix chains.** The first picture of each message above the replied-to one, up to `REPLY_CHAIN_DEPTH` links, rides as a reference image labelled EARLIER IN THE REPLY CHAIN (`ReplyChainImages.ts`), so a remix of a remix keeps the whole gag.
- **Catch me up.** `catch_up_discord_channel` (tools-service) → `GET /guild/channel-recap` (`ChannelRecap.ts`): a channel's messages since the asker last spoke there, or the last N hours, read live from Discord, at most 300 messages and 72 hours, only a channel the asker can read.
- **Right-click "Wolf Verdict" and "Lupos: Draw This".** `commands/context/wolfVerdict.ts` and `drawThis.ts` turn the right-click into the reply the member would have typed (`ContextAsk.ts`) and send it through `processMessage`, so every gate holds; his answer replies to the right-clicked message. "Show Lupos" stays registered as the fallback should Message Content ever be withdrawn.

## What the review asks for

Sources: Discord's
[Getting Started with Privileged Intent Review](https://docs.discord.com/developers/gateway/getting-started-with-privileged-intent-review),
the Developer Terms §5 and Developer Policy (effective 2024-07-08, the last
full text published in `discord/discord-api-docs`), and one developer's
[account of four 2026 rejections](https://www.zikeji.com/2026/07/21/seven-years-three-rejections-and-counting-the-discord-privileged-intent-saga/).

1. **A use case per intent**, specific, and why interactions (slash
   commands, buttons, @-mentions) cannot replace it. Answers are reported
   to be capped at 2,000 characters. The stated denial reasons: the use
   case does not require the intent, interactions could do it, the
   submission is unclear, or the use violates policy.
2. **Data handling:** what is stored, why, the retention policy and the
   security measures — or that data is processed in memory and discarded.
3. **A public privacy policy at a stable URL.** The form asks whether one
   exists, and the first rejection in the account above was for its
   absence. Terms §5(a): it must describe what is collected, how it is
   used and shared (third parties included) and how users request
   deletion. **Published 2026-10-10 at https://lupos.rod.dev/privacy**
   (lupos-client `src/app/privacy/page.tsx`); it also belongs in the
   Developer Portal under General Information → Privacy Policy URL. Change
   the page when what Lupos stores or shares changes.
4. **A deletion path.** Terms §5(b): delete data once it is no longer
   needed for the stated functionality, or when the user or Discord asks,
   and give users "an easily accessible way" to ask. **Lupos keeps
   everything indefinitely, and a deleted message is only soft-deleted
   (`isDeleted`).**
5. **Policy fit**, which the reviewer can check against what the app does:
   - Policy 20, "Do not mine or scrape any data … available on or through
     Discord": the 8.7 million-message archive and the clone / rescrape
     modes that page channel history into it.
   - Policy 16, "Do not use API Data to profile Discord users":
     `UserConversationSummaries` (76,000 per-user documents).
   - Policy 5, "Do not contact users on Discord without their explicit
     permission": the July 2026 invite campaign (3,848 DMs to members of
     another server, enumerated with Server Members; finished).
   - Terms §5(b) on sharing: message content reaches model providers
     through Prism — Gemini for replies, an OpenAI model for the ambient
     classifier, ElevenLabs for voiced replies — which must be bound as
     service providers and named in the privacy policy.
   - Terms §5(c): encryption at rest for stored API Data (Mongo and MinIO
     on the NAS — unconfirmed).
6. **Denials cover the whole request.** The rejections quoted in the
   account above read: "Denials apply to your whole request, not to
   individual intents. There is no partial approval." An intent with a
   weak case can sink one with a strong case.

After a missed deadline, a request can still be filed at any time.
Discord's promise that access continues during review covers apps that
still hold the intents, so Lupos runs without them until approval. No
turnaround time is published. Approved apps reapply every year.

## Recommendation

- **Request Server Members on its own.** Its uses are the moderation
  Discord names as the typical case, they run on events no interaction
  provides, and they store almost nothing.
- **Drop Presence.** Twitch's EventSub can announce streams for the
  members who link a channel, and game roles can be self-assigned in
  Onboarding or the role picker.
- **Message Content only as a separate, later request**, and only once the
  archive's retention, hard deletion and scraping modes have been settled —
  as it stands, the honest data-handling answer is the case against it.
  *Superseded 2026-10-15:* Server Members is approved, so a Message Content
  denial can no longer take it down, and the owner chose to apply now
  rather than leave replies, conversation context and highlights blind.

## The Message Content request (prepared 2026-10-15)

Same form as the Server Members request below. Check **Message Content
only** (Server Members is already approved; Presence stays off). Facts
behind the texts, checked 2026-10-15:

- Replies: Prism's stored prompts (`prism.agent_conversations`, project
  `lupos`) show replies to someone else's message carrying that message's
  text 21 of 24 times before 2026-10-09 and 0 of 31 times from 10-10 to the
  10-14 approval.
- Conversation window: `generateTextDetermineHowManyMessagesToFetch` picks
  5 / 20 / 50 / 75 / 100 messages; 500 are fetched for counts and keyword
  matching, and at most 100 reach the model.
- Highlights: five distinct members reacting (any emoji) repost a message
  to #highlights; posts since 10-10 have no text or image.
- Not claimed: ambient chime-ins (`CHANNEL_IDS_AMBIENT` is empty), the
  #jukebox text commands (no message there since 2025-12-08), and the
  deleted-message log. Its channel `CHANNEL_ID_DELETED_MESSAGES`
  (1392636842645520416, created beside #leavers-log …415) no longer
  exists, so it has been logging nothing. The Server Members request's
  Application Details still listed it, and a `/years` command that
  doesn't exist. Both are dropped below.

**Application Details** (1595 characters; the 2026-10-09 text
without `/years` and the deleted-message log)

```text
Lupos is the community bot of Whitemane Forever (discord.gg/classicwhitemane), a World of Warcraft community of about 15,000 members, and is in a few smaller servers. It does three things.

Character chat: when someone @-mentions Lupos or replies to one of its messages, it answers in character using an AI model. It can read images in the message, reply with a generated image, a sound effect or a voice clip, and set reminders. A simulated mood and needs (hunger, energy and so on) color its replies; they are shown live at https://lupos.rod.dev.

Games and statistics, as slash commands: /deathroll, /heist and /gold (dice and heist games played for virtual gold, no real money), /roll, /guesswho (guess who wrote an anonymous quote), /leaderboard, /heatmap, /wordcloud and /mentions (activity statistics from the server's message history), and /beatup and /shock (playful timeouts of a few seconds to a minute). Rotating roles go to the most active chatter and reactor, a birthday role to members who share their birthday, role pickers let members choose roles, and popular messages are reposted to a highlights channel.

Moderation for Whitemane Forever: new members are screened on join (accounts under four weeks old are removed, as are new accounts that match a known spam role pattern), mutes are re-applied to members who leave and rejoin, and moderators get a leave log.

Lupos keeps a log of the messages in its servers for these statistics, games and logs. Our privacy policy at https://lupos.rod.dev/privacy says what is collected, who it is shared with and how to have it deleted.
```

**Privacy Policy:** Yes, same answers as below
(https://lupos.rod.dev/privacy).

**Message Content Intent** (1913 characters)

```text
Members of Whitemane Forever, a World of Warcraft server of about 15,000, talk with Lupos as a character in chat. To answer well it needs messages that do not mention it, and Discord withholds those:

1. The message being asked about. Members reply to someone's message and @-mention Lupos ("@Lupos what does he mean?", "@Lupos draw this"). Discord sends the reply, not the message it replies to. Since October 9 Lupos has answered these blind; on October 15 it told a member the message they replied to was empty.
2. The conversation it is answering in. When a member @-mentions Lupos, replies to one of its messages or addresses it by name ("Lupos, ..."), it reads the channel's recent messages and passes the last 5 to 100 of them (50 by default) to the model, so it answers in context.
3. Highlights. A message that five or more members react to is reposted with its text and images to the #highlights channel. Since October 9 those reposts have been blank.
4. Moderation. Our moderators' rule removes laugh-only messages ("lol", "lmao") from members they list.

Interactions cannot do this. The message asked about and the conversation around it are other members' messages, and highlights and the moderation rule act on posts and reactions, not on commands. A message command hands over only the one message a member clicks, as an extra step every time, and never the conversation around it.

Data: to write a reply, the message Lupos answers, the messages around it and what it remembers of the member go to our AI providers (Google Gemini; OpenAI or Anthropic for some features; ElevenLabs for voice) only to produce that reply, never to train models. Lupos keeps a log of its servers' messages on a private server for highlights, its history commands and looking up earlier messages when asked. Deletion on request within 30 days, via rod.dev or a moderator. Privacy policy: https://lupos.rod.dev/privacy
```

**Screenshots** (non-expiring links, in lupos-client
`public/review/et4ny7yyxeb0/`, live once that branch is deployed):

- https://lupos.rod.dev/review/et4ny7yyxeb0/message-content-blind-reply.png
  — 2026-10-15 in #politics: "@Lupos draw this" on another member's
  message, and Lupos answering that it was empty (that member's text is
  blurred).
- `highlights-before.png` / `highlights-after.png`, to be taken by the owner:
  the #highlights repost of 2026-09-26
  (https://discord.com/channels/609471635308937237/1295184997006708807/1553267749831184417)
  beside the blank one of 2026-10-15
  (https://discord.com/channels/609471635308937237/1295184997006708807/1560409571309125834).

**"Are you storing any API Data off-platform (outside of Discord)?"**
(966 characters)

```text
Yes. Lupos keeps:
- a log of the messages in its servers (author ID and name, channel, time, text and attachments) for the #highlights channel, its statistics and games commands, and so it can look up earlier messages when a member asks about them;
- short notes of what members tell it in conversation, so it can remember them;
- the moderation outcome of member events (user ID, rule applied, time) in the bot's log, which rotates within days;
- the birthday of members who opt in, until they ask for it to be removed.

Messages sent to our AI providers are processed only to write the reply and are not used to train models.

Everything is stored on a private server run by the owner, in a database and file store that are not reachable from the internet, with access limited to the owner. Members can have their data deleted by messaging rod.dev on Discord or a server moderator; requests are handled within 30 days. Privacy policy: https://lupos.rod.dev/privacy
```

Then, as on the approved Server Members request: "storing API Data for 30
days or less?" — **No**; deletion contact — rod.dev on Discord or a
moderator in Whitemane Forever, within 30 days; "encrypting the data that
you store at rest?" — **No**.

## The request (prepared 2026-10-09)

The Developer Portal's Request Intents form has: Application Details ("What
does your application do?"), "Do you have a public Privacy Policy telling
your users about their data usage?" (Yes / No), a checkbox per intent with
its use case, and an acknowledgement certifying the answers are accurate
and complete and that the app complies with the Developer Terms and
Developer Policy. Only Server Members was to be checked. The form keeps no
copy, so these are the texts as prepared; correct them here if the
submission differed.

**Application Details** (1644 characters)

```text
Lupos is the community bot of Whitemane Forever (discord.gg/classicwhitemane), a World of Warcraft community of about 15,000 members, and is in a few smaller servers. It does three things.

Character chat: when someone @-mentions Lupos or replies to one of its messages, it answers in character using an AI model. It can read images in the message, reply with a generated image, a sound effect or a voice clip, and set reminders. A simulated mood and needs (hunger, energy and so on) color its replies; they are shown live at https://lupos.rod.dev.

Games and statistics, as slash commands: /deathroll, /heist and /gold (dice and heist games played for virtual gold, no real money), /roll, /guesswho (guess who wrote an anonymous quote), /leaderboard, /heatmap, /wordcloud, /mentions and /years (activity statistics and throwbacks from the server's message history), and /beatup and /shock (playful timeouts of a few seconds to a minute). Rotating roles go to the most active chatter and reactor, a birthday role to members who share their birthday, role pickers let members choose roles, and popular messages are reposted to a highlights channel.

Moderation for Whitemane Forever: new members are screened on join (accounts under four weeks old are removed, as are new accounts that match a known spam role pattern), mutes are re-applied to members who leave and rejoin, and moderators get a leave log and a deleted-message log.

Lupos keeps a log of the messages in its servers for these statistics, games and logs. Our privacy policy at https://lupos.rod.dev/privacy says what is collected, who it is shared with and how to have it deleted.
```

**Privacy Policy:** Yes. "Where is your Privacy Policy available?":

```text
In Lupos's Discord bio (About Me) and in its app settings, both linking to https://lupos.rod.dev/privacy.
```

"Please share a link to your Privacy Policy": https://lupos.rod.dev/privacy
(also set in the portal's General Information → Privacy Policy URL, and
added to the Description, which is Lupos's bio).

**Server Members Intent** (1353 characters)

```text
Lupos is the community bot of Whitemane Forever, a World of Warcraft server of about 15,000 members. Server Members powers moderation that acts on member events, not on anything a member sends to the bot, so interactions cannot replace it:

1. Join screening (GUILD_MEMBER_ADD): accounts younger than four weeks are removed on join, the usual source of raid and alt accounts; a member muted from our politics channel who leaves and rejoins gets the mute back instead of evading it.
2. Onboarding (GUILD_MEMBER_UPDATE): when a member completes Community Onboarding, Lupos repeats the join screening, refreshes the role-picker message and sends one direct message offering an optional birthday role.
3. Role screening (GUILD_MEMBER_UPDATE): a new account that takes a specific pair of onboarding roles in its first four weeks, the pattern our spam accounts follow, is removed.
4. Leave log (GUILD_MEMBER_REMOVE): moderators see who left, when they joined and which roles they held.
5. Sweeps run by hand by the server owner apply rules 1 and 3 to existing members, which needs the member list.

Data: member events are processed in memory. We keep only the moderation outcome (user ID, rule, time) in our logs and, if the member opts in, their birthday. Nothing from these events is shared with third parties. Privacy policy: https://lupos.rod.dev/privacy
```

**Screenshots** ("links to screenshots and/or videos that demonstrate your
use case", required per intent): the Audit Log filtered to Lupos's Kick
Member entries (2026-10-10: 95 of its last 100 kicks were "Forbidden role
combo: Horde + Apex Legends (joined 0d ago)", 5 "Account too new"), the
#leavers channel's "… has left the server" embeds, and the #self-roles
pickers — hosted somewhere whose links do not expire (Discord attachment
links do). Hosted 2026-10-10 in lupos-client `public/review/et4ny7yyxeb0/`
(unlisted, linked from nowhere on the site):

- https://lupos.rod.dev/review/et4ny7yyxeb0/audit-log-kicks.png
- https://lupos.rod.dev/review/et4ny7yyxeb0/leavers-log.png
- https://lupos.rod.dev/review/et4ny7yyxeb0/self-roles.png — every count reads "(0)":
  the counts come from the member list, which Lupos lost with the intent.

**"Are you storing any API Data off-platform (outside of Discord)?"**
(845 characters)

```text
Yes. From member events Lupos stores only:
- the moderation outcome (user ID, rule applied, time) in the bot's log, which rotates within days; Discord's audit log keeps the same record on-platform;
- the birthday of members who opt in through the birthday prompt, kept until they ask for it to be removed.

Lupos also keeps a log of messages in its servers (author ID and name, channel, time, and text and attachments when Discord provides them) for its statistics and games, as the privacy policy describes.

Everything is stored on a private server run by the owner, in a database and file store that are not reachable from the internet, with access limited to the owner. Users can have their data deleted by messaging rod.dev on Discord or a server moderator; requests are handled within 30 days. Privacy policy: https://lupos.rod.dev/privacy
```

Facts behind it, checked 2026-10-10: the bot's container log is json-file
3 × 10 MB and starts over on every redeploy; MongoDB (27017) and MinIO
(9000) time out from outside the network (check-host.net, six nodes).

**After "Yes" to off-platform storage**, the form asks three more things:

- "Are you storing API Data for 30 days or less?" — **No** (the message log,
  birthdays and game records are kept longer).
- "How do users contact you to request deletion of their activity data?" —
  rod.dev on Discord, or a moderator in Whitemane Forever; handled within
  30 days, as the privacy policy says.
- "Are you encrypting the data that you store at rest, as is required by our
  developer policy?" (Terms §5(c)) — **not yet, so the honest answer is No.**
  Checked 2026-10-10: DSM 7.2.1 with no dm-crypt device and no encrypted
  shared folder; MongoDB (`supermongo`, 7.0 Community, 45 GB) and MinIO
  (95 GB) live in `/volume1/docker` on plain Btrfs. Encrypting means an
  encrypted shared folder or volume in DSM and moving both data directories
  into it, which stops every service that uses them while it runs.
