# How Lupos pictures people

A design, not built. It gives Lupos a lasting picture of what each member looks like: members can change it by telling
him, their avatar and a photo they give go into it, and he develops it himself. Two critics (GPT-6.3 Astra and Gemini 4
Neon) read two drafts against this repository; what they found is worked in.

The owner's request, 2026-12-28: "so users can get lupos to change his visual perspective as to how people look like,
and for him to also evolve it on his own as time goes on, based on converastions, while also mixing in their profile
image and other images into the mix."

## Why it does not work today

- A fresh drawing request shows the model the last 5 messages (`AIService.generateTextDetermineHowManyMessagesToFetch`);
  other messages get 50, and 75 or 100 when they refer back. The 500 that `ReplyHistory` fetches only serve to find who
  is meant. A look told in chat is usually gone within minutes.
- Prism's memory skips jokes, holds back what one member says of another, and recalls by similarity, not by person.
- `generate_image` is told to base a person "ONLY" on their reference picture, which contradicts any other look.
- Some looks are written by hand in `MessageConstants.customContextWhitemane` (Monad "is Wario"). Members cannot see or
  change them.
- The avatar of the person being replied to is left out (`TurnReferences`), "Draw This" included.

## The record

`PersonLooks` in the `lupos` database, unique on `{guildId, userId}`, written with a revision check.

| field | holds |
|---|---|
| `traits` | one each for body, face, hair and clothes, and up to three extras: text (120 characters), `replaces` or `adds`, origin (`subject`, `member`, `lupos`), who, the source messages and channel, created, last seen |
| `photo` | one, given by the subject, resized and kept in the document: the MinIO bucket is publicly readable |
| `blocked` | the last 20 ideas the subject struck |
| `locked`, `off` | only the subject may change it; keep nothing |

`PersonLookChanges` holds every attempt with its outcome: the receipt, the limits, the history and undo all read it.

There is no written summary. Code puts a drawing's description together from the live traits each time, so nothing
drifts through nightly rewriting.

## Telling him

`change_look(userId, part, look, effect)`, one part a call, all the extras together. An empty look removes what is there.
Anyone may set anyone's look, at once.

- Only from a message addressed to him: not ambient turns, scheduled turns, right-click asks or quoted text.
- Only where messages may be repeated anywhere (`ChannelVisibility.mayBeRepeated`). He does not converse in DMs.
- What the subject set stays until the subject releases it. Otherwise the latest wins, unless locked.
- `CensorService`, then one cheap model check that also reads `blocked`. It refuses mockery of race, disability, illness
  or religion, sexual content, private facts, and a struck idea in other words. If the check fails, the change is
  refused.
- Five messages a day per requester may change looks; bots have none.
- A member who says they are under 18 has their look erased and switched off; only a moderator can undo that.

**The receipt is written by code.** After a turn that tried to change a look, lupos-bot reads `PersonLookChanges` by the
source message and adds a small grey line: "-# look kept: vespertine, body: wooden log" or "-# not kept: locked by
vespertine". It is read from the database, so it holds after a timeout, and it is posted even when he answers with a
reaction alone. No line means nothing was kept, whatever he says.

## Pictures

- **Avatar.** Attached to drawings as today, now also for the replied-to person when they are the one drawn, and
  described through the existing `AvatarCaptions` cache when first needed. Where the body is replaced, it lends colours
  and accessories.
- **Photo.** Kept only when its subject gives it: "Lupos: This Is Me" on their own message, or `/look photo`. The first
  still image, checked before it is stored, deleted with the record. He never guesses that a posted picture is someone,
  and never compares faces.

## Developing it himself

Behind a runtime switch in `BotSettingsService`, off.

- **Noticing.** After a reply, in the same channels, a cheap call reads the members' messages for remarks on how someone
  looks or is pictured, jokes included. Each is kept 30 days as an observation and never drawn from.
- **Deciding.** Once a night (the date kept in `BotState`, since jobs also run at boot) the model may propose one change
  for each member with something new. Code applies it only if two different people said it, or the subject did, or it is
  one of at most two inventions of his own. It passes the same checks as a told change, and it leaves alone the subject's
  own traits and any replacement told in the last 60 days.
- **Fading.** What he noticed or invented is drawn for 60 days after it was last seen, then as a small nod for 30, then
  not. What he was told stays.

Clean-up runs every night, switch or no switch: traits whose source message is gone, and members who left.

## Drawing

- When a drawing is expected, the looks of those in it go into the per-turn context, so his prompt agrees. Other turns
  carry none, which keeps the jokes out of ordinary replies.
- `generate_image` gains `people`, member ids only. tools-service adds the ids lupos-bot named for the turn and asks
  lupos-bot for their looks and pictures. The model can say who, never what they look like, and someone he only thinks
  of late is covered.
- tools-service writes one cast line per person, with the number of their reference or none. The "ONLY" rule becomes:
  this request's words, the cast line, the photo, the avatar.
- Reference places go to the picture being edited, then one picture per person (photo before avatar), then the rest. Past
  the image model's limit for people, a cast line goes without a picture.
- Each drawing keeps the ids of its cast. In an edit, those people stay as drawn and only new ones get a cast line.
  `ImageRules` win over looks.

## Seeing and controlling it

`/look view [member]` answers only the asker: the traits and who set each; the photo only to its subject. The subject can
strike a trait (it is blocked), release, lock, clear (erase, may begin again) or switch off (erase, stay off). Members
with the server's Manage Messages permission can strike and clear for others.

A strike stops the idea being kept or added to a drawing. Someone can still ask for it in words, once, as today.

The hand-written looks move into records of origin `lupos`, by a list of titles and member ids checked by the owner; the
rest of that lore stays.

## Safety of the routes

Reads carry private data, and `apiAuth` lets GET requests through and lets everything through when no secret is set. Both
new routes are POST and refuse when the secret is absent or the guild, requester, channel or source message is missing.

## Policy

Discord's Developer Policy 16 says not to use API data "to profile Discord users", with no exception for consent, and its
Developer Terms require approval again before an app moves materially beyond what was reviewed. A look somebody dictates
is close to a setting. Noticing and deciding are nearest that line. The privacy page is updated before anything is kept.

## Order

1. The record, `change_look`, the receipt, `/look`, drawing with it, the hand-written looks moved.
2. The avatar's part and the photo.
3. Noticing and the nightly change, switched off.

A drawn portrait used as a reference waits until pictures show that text is not enough.

It touches lupos-bot, prism-service (persona, tool allow-list, evals), tools-service (`generate_image`, the new tool, the
image prompts) and the privacy page in lupos-client.

## Done when

- A look told in one channel is in the image prompt of a drawing made in another, in a fresh session, with the telling
  message and matching lore absent from the model's whole input.
- A `people` entry with a description is refused; an id outside the server returns nothing; both routes refuse without
  the secret.
- A struck idea stays out in other words, by the nightly change, and for a moved look (Monad).
- The receipt matches the database when kept, refused, timed out and never called, and after a reaction alone.
- "Draw This" and "draw the person I'm replying to" include that person, with and without an avatar.
- Sixty nights of invented observations never break the limits above.
- Twelve pictures of invented members (a replaced body, extras, a photo avatar, a group of four), about $2: at least
  eleven with every look on the right person.

## Risks

- The server settles on a cruel look for someone who never opens `/look`. The receipt is public and moderators can
  strike, but nobody is told in private.
- He does not call the tool. The missing receipt shows it; an eval case counts how often.
- The image model mixes looks between people in a large group.
