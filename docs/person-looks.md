# How Lupos pictures people

Lupos keeps a lasting picture of what each member looks like: members change it by telling him, their avatar and a photo
they give go into it, and he develops it himself. The code is in `src/services/looks/`; tools-service holds the tools and
puts the looks into the image prompt (`ImageCastService`), prism-service tells him when to use them.

The owner's request, 2026-12-28: "so users can get lupos to change his visual perspective as to how people look like,
and for him to also evolve it on his own as time goes on, based on converastions, while also mixing in their profile
image and other images into the mix."

## Why it did not work before

- A fresh drawing request shows the model the last 5 messages (`AIService.generateTextDetermineHowManyMessagesToFetch`);
  other messages get 50, and 75 or 100 when they refer back. The 500 that `ReplyHistory` fetches only serve to find who
  is meant. A look told in chat is usually gone within minutes.
- Prism's memory skips jokes, holds back what one member says of another, and recalls by similarity, not by person.
- `generate_image` was told to base a person "ONLY" on their reference picture, which contradicts any other look.
- Some looks were written by hand in `MessageConstants.customContextWhitemane` (Monad "is Wario"). Members could not see
  or change them.
- The avatar of the person being replied to was left out (`TurnReferences`), "Draw This" included.

## The record

`PersonLooks` in the `lupos` database, unique on `{guildId, userId}`, written with a revision check.

| field           | holds                                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `traits`        | one each for body, face, hair and clothes, and up to three extras: text (120 characters), `replaces` or `adds`, origin (`subject`, `member`, `lupos`, `lore`), who, the source messages and channel, created, last seen |
| `photo`         | one, given by the subject, resized and kept in the document: the MinIO bucket is publicly readable                                                                                                                      |
| `blocked`       | the last 20 ideas the subject struck                                                                                                                                                                                    |
| `locked`, `off` | only the subject may change it; keep nothing                                                                                                                                                                            |
| `erasedAt`      | when it was last erased: nothing said before that counts any more                                                                                                                                                       |

`PersonLookChanges` holds every attempt with its outcome for 90 days: the receipt and the limits read it. An attempt is
written down as `pending`, claimed as `writing` once it passed every check, and `kept` only when the look holds it
(`LookLedger`). Its words are stored from `writing` on and go again if it fails, so what was refused leaves none behind.
A change worked out before a strike or an erasure is refused when it comes to be written. There is no undo: the old look
can be told again.

There is no written summary. Code puts a drawing's description together from the live traits each time, so nothing
drifts through nightly rewriting.

## Telling him

`change_discord_look(userId, part, look, effect)`, one part a call, all the extras together. An empty look removes what is there.
Face is all of the head but its hair (ears, beard, horns); clothes take in hats.
Anyone may set anyone's look, at once.

- Only from a message addressed to him: not ambient turns, scheduled turns, right-click asks or quoted text.
- Only where messages may be repeated anywhere (`ChannelVisibility.mayBeRepeated`). He does not converse in DMs.
- What the subject set stays until the subject releases it. Otherwise the latest wins, unless locked.
- `CensorService`, then one cheap model check that also reads `blocked`. It refuses mockery of race, disability, illness
  or religion, sexual content, private facts, and a struck idea in other words. If the check fails, the change is
  refused.
- Five messages a day per requester may change looks, ten changes each; a refused one costs nothing. Bots have none.
- The sources are the messages it was told in: the one that asked him, and the follow-ups he read in the same turn, as
  far as their words are in it (`LookTurns.messagesTelling`). Deleting any of them takes the look back.
- A member who says they are under 18 has their look erased and switched off; only a moderator can undo that.

**The receipt is written by code.** After a turn that tried to change a look, lupos-bot reads `PersonLookChanges` by the
source message and adds a small grey line: "-# look kept: vespertine, body: wooden log" or "-# look not kept:
locked by them (vespertine)". It is read from the database, so it holds after a timeout, and it is posted even when he
answers with a reaction alone or not at all. It names everything that was kept and the last five refusals. Reading it
closes the turn, and a tool call that comes later is refused. When a write has not ended or the database cannot be read,
it says "look not confirmed". So no line means nothing was kept, whatever he says; a line like it in his own words is
taken out.

## Pictures

- **Avatar.** Attached to drawings as today, now also for the replied-to person when they are the one drawn, and
  described through the existing `AvatarCaptions` cache when first needed. Where the body is replaced, it lends colours
  and accessories: as a picture when they are drawn alone, in words beside anyone else.
- **Photo.** Kept only when its subject gives it: right-click their own message, Apps, "Lupos: This Is Me". The first
  still image, checked before it is stored, deleted with the record or with that message. He never guesses that a
  posted picture is someone, and never compares faces.

## Developing it himself

Behind a runtime switch, the server list `GUILD_IDS_LOOKS_NOTICED` in `BotSettingsService`: on in the primary server
and off while Discord withholds Message Content. The environment variable only seeds the list at the first boot (set and
empty: off everywhere); from then on it is changed through `POST /bot/settings/GUILD_IDS_LOOKS_NOTICED`, and removing every server switches noticing off.

- **Noticing.** After a reply, in the same channels, a cheap call reads the members' messages for remarks on how someone
  looks or is pictured, jokes included. Each is kept 30 days as an observation and never drawn from.
- **Deciding.** Once a night (the date kept in `BotState`, since jobs also run at boot) the model may propose one change
  for each member with something new: 40 members a night and 30 remarks each, the rest waiting for the next. Code
  applies it only if two different people said it, or the subject did, or it is one of at most two inventions of his
  own. It passes the same checks as a told change, and it leaves alone the subject's own traits and any replacement told
  in the last 60 days.
- **Fading.** What he noticed or invented is drawn for 60 days after it was last seen, then as a small nod for 30, then
  not. What he was told stays.

What came from a message goes when the message is deleted, at once if he hears of it and that night if he did not. The
clean-up runs every night, switch or no switch, and takes out members who left too.

## Drawing

- When a drawing is expected, the looks of those in it go into the per-turn context, so his prompt agrees. Other turns
  carry none, which keeps the jokes out of ordinary replies.
- `generate_image` takes `people`, member ids only. tools-service adds the ids lupos-bot named for the turn and asks
  lupos-bot for their looks and pictures. The model can say who, never what they look like, and someone he only thinks
  of late is covered.
- tools-service writes one cast line per person, with the number of their reference or none. The "ONLY" rule becomes:
  this request's words, the cast line, the photo, the avatar.
- The image model takes 14 references. What is attached already stays, bound to its owner by the member id in an
  avatar's address, else by a name only one of them has. A photo takes the place of its owner's avatar; whoever has no
  picture attached gets one while places are left, before any emoji; the rest are described by their avatar in words (a
  second request, `inWords`). So is somebody whose body is replaced when others are drawn too: given the picture, the
  image model put that face on one of the others.
- Each drawing keeps the ids of its cast, found again by its message or by the exact file posted anew. In an edit,
  those people stay as drawn, also when it asks for nobody, and only new ones get a cast line.
  `ImageRules` win over looks.

## Seeing and controlling it

There is no command: people ask him, and he uses `manage_discord_look`. Anyone can see the traits and who set each; that
there is a photo, only its subject. The subject can strike a trait (it is blocked), release, lock, clear (erase, may
begin again), remove the photo or switch off (erase, stay off). Members with the server's Manage Messages permission can
strike, clear, switch off and remove the photo for others.

A strike stops the idea being kept or added to a drawing. Someone can still ask for it in words, once, as today.

Seven hand-written looks move into records of origin `lore`, once (`LoreLooks`): they don't fade, anyone may replace
them, and a struck one stays away. Three stay in the lore because no member was found for them: Rich, Xinthan and
Simpfarmer.

## Safety of the routes

Reads carry private data, and `apiAuth` lets GET requests through and lets everything through when no secret is set. The
three routes (`routes/guild/LookRoutes.ts`) are POST and refuse when the secret is absent or the guild, requester or
channel is missing. A change needs the source message too. Seeing a look and drawing need only that the requester can read
the channel (`LookReaders`), since a right-click ask was never posted and has no message to name.

## Policy

Discord's Developer Policy 16 says not to use API data "to profile Discord users", with no exception for consent, and its
Developer Terms require approval again before an app moves materially beyond what was reviewed. A look somebody dictates
is close to a setting. Noticing and deciding are nearest that line. The privacy page is updated before anything is kept.

A drawn portrait used as a reference waits until pictures show that text is not enough.

## Done when

- A look told in one channel is in the image prompt of a drawing made in another, in a fresh session, with the telling
  message and matching lore absent from the model's whole input.
- A `people` entry with a description is refused; an id outside the server returns nothing; the routes refuse without
  the secret.
- A struck idea stays out in other words, by the nightly change, and for a moved look (Monad).
- The receipt matches the database when kept, refused, timed out and never called, and after a reaction alone.
- "Draw This" and "draw the person I'm replying to" include that person, with and without an avatar.
- Sixty nights of invented observations never break the limits above.
- Twelve pictures of invented members (a replaced body, extras, a photo avatar, a group of four), about $2: at least
  eleven with every look on the right person.

## Risks

- The server settles on a cruel look for someone who never asks him about it. The receipt is public and moderators can
  strike, but nobody is told in private.
- He does not call the tool. The missing receipt shows it; an eval case counts how often.
- The image model mixes looks between people in a large group.
