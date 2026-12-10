# Chat bridge

The bridge is a small Node service in `bridge/` that joins one Discord text channel to one iMessage group chat in both directions. People who do not use Discord can follow and join that Discord channel from iMessage. The bridge runs in Docker on a Mac that can reach BlueBubbles, and it records delivery failures and recoveries in its local logs.

The stack is Node 26 with two runtime dependencies: discord.js 14.28.1 and socket.io-client 4.8.4. The latter listens to BlueBubbles for typing indicators. The Docker image adds ffmpeg and ffprobe for converting attachments, plus a Python virtualenv with rlottie-python and pillow for rendering Lottie stickers. The `npm test` command in `bridge/` runs the tests with Node's built-in runner. The media tests skip when ffmpeg is missing, and the Lottie render test also skips when Python with rlottie-python is missing.

```mermaid
flowchart LR
  D[Discord channel] -- messages, reactions, typing, catch-up --> B[bridge]
  B -- webhook Chat Bridge --> D
  B -- reactions and typing as the bot --> D
  BB[BlueBubbles] -- polled every 3 s --> B
  BB -- typing events over socket.io --> B
  B -- messages, replies, tapbacks, typing as your Apple ID --> BB
  BB --- I[iMessage group]
  B -- attachments to convert --> F[ffmpeg]
  B -- delivery failures and recoveries --> L[local logs]
```

## How messages cross

### Discord to iMessage

A person's message in the bridged channel goes into the iMessage group from your Apple ID through BlueBubbles. iMessage has one sender, so the bridge prefixes the text with the author's name as described under Names: `Name: text`. Text goes through the Private API first, with AppleScript as the fallback. Attachments try the Private API, then AppleScript, and the bridge remembers which method worked and uses it for later sends. If the Private API cannot send attachments (BlueBubbles answers 500 with NSInvalidArgumentException on some macOS versions), attachments go by AppleScript, which takes about 1.5 to 4 seconds per send.

Discord bold (`**x**`), italic (`*x*` or `_x_`), underline (`__x__`), and strikethrough (`~~x~~`) arrive in iMessage bold, italic, underlined, or struck through, including combinations such as `***x***` and nested marks, because the bridge removes the marks and sends their span positions in BlueBubbles' `textFormatting` field for the BlueBubbles server to apply as iMessage text styles. Styling needs macOS 15 or later on the BlueBubbles Mac, the Private API, and a BlueBubbles server and helper that support `textFormatting` (the stock helper does not call it, and a patched server and rebuilt helper do). If BlueBubbles refuses a styled send, the bridge sends the same text unstyled, so the words always arrive. Everything else becomes plain text: inline code loses its backticks, a code block keeps its lines, a spoiler reads `(spoiler) text`, heading and quote symbols are removed, a masked link reads `text (url)`, and an asterisk or underscore inside a word, as in `snake_case` or `2*3`, is left alone. An edited message loses its styling, because the bridge carries a Discord edit as a native iMessage edit and the BlueBubbles edit call takes plain text only.

A Discord message that is entirely one `||spoiler||` goes to iMessage as invisible ink with the spoiler marks removed, while a spoiler inside a longer message still reads `(spoiler) text`. A message that starts with one of these tags in square brackets picks an iMessage send effect, and the bridge removes the tag from the words: `[slam]`, `[loud]`, `[gentle]`, `[echo]`, `[spotlight]`, `[balloons]`, `[confetti]`, `[love]`, `[lasers]`, `[fireworks]`, `[shootingstar]`, or `[celebration]`. Tags match without regard to case, and a tag with no words after it goes as ordinary text. The bridge sets the effect through the `effectId` field of the BlueBubbles Private API text send, and if BlueBubbles returns an error for that send, the message goes through without the effect.

With `replies` in `FEATURES`, a Discord reply to a message that crossed becomes a native iMessage reply, using the BlueBubbles `selectedMessageGuid` and `partIndex` fields, so it shows threaded in the group. If the replied-to message is not in the link map, the reply falls back to the text form `Name (replying to Other: "snippet"): text`.

Custom emoji inside text become `:name:`. A message that is only one custom emoji crosses as the emoji's picture. An animated emoji crosses as a GIF, or as its still PNG frame if the GIF cannot be converted or sent. Picture stickers (PNG and APNG) cross as images. With `media` on, a Lottie sticker crosses as a looping GIF rendered from its animation, as described under Media, and otherwise it crosses as `[sticker: name]`. A forwarded Discord message crosses with its snapshot content, text and attachments included. Attachments are converted for iMessage as described under Media.

### iMessage to Discord

The bridge polls BlueBubbles for new messages in the group every 3 seconds (set with `POLL_MS`). It posts each one to the channel through a channel webhook named by `WEBHOOK_NAME` (default "Chat Bridge"), under the sender's name followed by "(iMessage)", with all pings disabled.

An iMessage reply (one with a `threadOriginatorGuid`) cannot become a Discord reply, because a webhook post cannot set a message reference. The post instead opens with a small gray quote line: `-# replying to Other: "snippet"`. Attachments are downloaded from BlueBubbles and converted for Discord as described under Media.

The bridge asks BlueBubbles for each message's attributed body and turns bold, italic, underline, and strikethrough runs into the matching Discord markdown (`**`, `*`, `__`, `~~`), keeping spaces at the edge of a run outside the marks because Discord does not style marks that touch a space. A message with no styled runs crosses as its plain text.

An iMessage sent with invisible ink arrives in Discord as a `||spoiler||`. Discord cannot play any other send effect (slam, loud, gentle, or a screen effect), so the bridge ends the post with a small gray line such as `-# sent with Slam effect`.

### Names

BlueBubbles identifies iMessage senders by phone number or email. The members file maps each address to a display name. Numbers match on their last ten digits, and emails match case-insensitively. An unknown sender shows as "iMessage ...1234" with the last four digits of the address. The bridge re-reads the members file on every poll, so edits apply without a restart.

For a Discord author, the bridge looks up the Discord names file by user ID, username, global name, and then server nickname, and uses the first match. When nothing matches, it uses the author's server nickname or display name. Both files can be changed from Discord with `/name`. In iMessage, the `Name:` prefix at the front of each Discord message is sent in bold through the same text styling that carries Discord bold and italic, so it reads like a chat header; if a styled send is refused, the whole message is sent unstyled.

### The /name command

`/name` sets the name shown for a person on the other side of the bridge. It works in the bridged channel of every instance, whatever `FEATURES` says, and takes two required arguments, `who` and `name`.

`who` is a phone number, an email address, a Discord user ID (17 to 20 digits), a `<@id>` mention, or a Discord username. A phone number can include a leading plus, spaces, and punctuation, and ten digits are read as a US number and stored as `+1` followed by the ten digits. A phone number or email sets the display name for an iMessage sender in the members file, replacing any older spelling of that number. A Discord ID, mention, or username sets the name iMessage readers see in front of that person's messages, stored in the Discord names file under the lowercase ID or username.

`name` is one line of at most 32 characters. The name `?` (or `show`, `check`, `view`) shows the current entry, and `clear` (or `remove`, `delete`, `none`, `reset`, `-`) removes it. Only the person who ran the command sees the reply, because it can contain a phone number. Writes are serialized and replace the file whole.

Members can set or clear their own display name using their Discord ID, mention, username, or explicitly linked iMessage address. Those display names take precedence when showing the user and do not create or redirect mentions. Changing any other participant's name requires Manage Channels in the bridged channel. A moderator can use a matching short name on both sides to set up a mention without an explicit link.

The bot registers `/name` in the guild at startup, which needs the `applications.commands` scope. If Discord refuses the registration with error 50001, the log says to re-invite the bot with that scope. Each bridge instance answers `/name` only in its own bridged channel.

### Mentions

With `mentions` in `FEATURES`, a mention on one side becomes a mention on the other. Without it, a mention in either direction crosses as the plain name text.

From Discord, a mention of a member who is known on the iMessage side becomes a native iMessage mention, shown in blue and notifying that person. A typed `@Name` in a Discord message also works for an iMessage person known by name, either by full name or by a first name that only one person has. The `Name:` header, bold and italic styling, and replies are unchanged, and each mention keeps its position after the header.

From iMessage, a native iMessage mention becomes a Discord mention (`<@id>`) that pings the member. A mention of someone with no Discord side shows as `@Name` text. A typed `@Name` in an iMessage that matches exactly one Discord member also becomes a ping.

Discord does not know iMessage addresses, and iMessage does not know Discord ids, so the bridge keeps the join between them. It matches people in this order:

1. An explicit link made with `/link`, stored in `links.json` as a Discord user id and an address.
2. The same moderator-configured short name on both sides. The address's name in `members.json` matches the name under the member's Discord ID or username in `discord-names.json`, and exactly one name matches.
3. For typed names in iMessage text only, a search of the server's members by display name, global name, nickname, or username. A first name counts when only one member has it.

A name that fits more than one person points at nobody. An explicit link uses the address stored in the link. When the bridge matches by name, it treats two addresses under one name as one person and prefers a phone number in the group. The bridge reads the group's participants from BlueBubbles.

Discord posts that come from iMessage allow pings only for members the bridge resolved itself. Roles, `@everyone`, `@here`, and ids typed in the text never ping. The bridge uses private characters from U+E000 to U+E01F as internal markers and strips them from every message, so a message cannot forge a mention.

A message with mentions goes to BlueBubbles' multipart message route with one part per text run, all in message part 0. Each mention part has `mention` set to the person's address, and the `textFormatting` ranges are clipped to each part. The BlueBubbles Private API helper has to join the text parts into a single attributed string. The helper that ships with BlueBubbles puts a line break around each part and ignores per-part styling, so the deployed helper is patched to append all text parts into one string and apply each part's formatting. If BlueBubbles answers the multipart send with an HTTP error, the bridge sends the message without the mentions, as plain text with the same styling.

BlueBubbles reports an incoming iMessage mention as a run in `attributedBody` with the attribute `__kIMMentionConfirmedMention` holding the person's address.

The bridge's own iMessage sends come from the Mac's own Apple ID. BlueBubbles marks them sent-by-me, and the bridge never relays them to Discord. A mention sent straight through BlueBubbles from that account therefore does not show up in the Discord channel.

### The /link command

`/link member phone [name]` ties a Discord member to their iMessage address so mentions cross between them. A link is only needed when the two sides do not already share the same short name.

| Option | Required | Value |
| --- | --- | --- |
| `member` | yes | The Discord member |
| `phone` | yes | Their iMessage phone number or email, in the same formats as `/name` (ten digits are read as US +1) |
| `name` | no | A short name of at most 32 characters, shown on both sides |

Members linking themselves get a private confirmation code. They must send the exact command from the requested address in the bridged iMessage group within 10 minutes. The bridge keeps the confirmation out of Discord and updates the original private reply. Members can remove their own link without confirmation. Changing or removing another member's link requires Manage Channels in the bridged channel. An address that already has a link must be unlinked before another member can claim it. If the address already matches a different member by name, a moderator must review that mapping first.

The command stores the link in `links.json` as the Discord user ID and the address. It also sets the short name on both sides, in `members.json` and `discord-names.json`. A member who omits `name` keeps any existing Discord short name. Giving `clear`, `remove`, `delete`, `none`, `reset`, or `-` as the phone removes the link.

The reply can contain a phone number, so it is ephemeral and only the person who ran the command sees it.

The bot registers `/link` when `FEATURES` includes `mentions`. The command appears guild-wide, and it answers only in a bridged channel. If the bridge in that channel has mentions disabled, the reply says so.

### Reactions

Reactions cross only when `FEATURES` includes `reactions`. A Discord reaction becomes an iMessage tapback on the matching message, and an iMessage tapback becomes a reaction on the matching Discord message. iMessage has six classic tapbacks (love, like, dislike, laugh, emphasize, question). Since iOS 17 and macOS 26, Messages also has free-choice emoji tapbacks, where any single emoji can be a tapback. The table lists the six classic tapbacks, the Discord emoji and custom emoji names that fall back to each, and the reaction each classic tapback becomes on Discord:

| iMessage tapback | Discord emoji that map to it | Custom emoji name contains | Reaction on Discord |
| --- | --- | --- | --- |
| love | all hearts (red, orange, yellow, green, blue, purple, black, white, brown, pink, light blue, grey, sparkling, growing) and heart-faces | heart, love, kiss, hug | heart |
| like | thumbs-up, OK, clap, raised hands, fire, 100, check mark, handshake, prayer hands, sunglasses | thumbsup, like, yes, ok, clap, fire | thumbs up |
| dislike | thumbs-down, X, no-entry, prohibited | thumbsdown, no | thumbs down |
| laugh | laughing and grinning faces, skull, melting face | laugh, lol, lmao, rofl, joy, kek | laugh or joy |
| emphasize | double exclamation, exclamation marks, warning, siren, screaming and shocked faces | exclam, bang, alert, siren, warning | exclamation or bangbang |
| question | question marks, thinking face, monocle, confused face, shrug | question, confused, huh, hmm | question |

A Discord reaction with one of the six exact tapback emoji (thumbs up, thumbs down, red heart, face with tears of joy, double exclamation mark, or question mark) goes as the classic tapback of that type. Any other single Unicode emoji, such as a smiling imp, a fire, a purple heart, or a thumbs up with a skin tone, goes as a free-choice emoji tapback, so iMessage shows the same emoji. A custom Discord emoji has no Unicode value, so the bridge matches its name against the third column, and a static one that matches is sent as the nearest of the six.

Because a tapback can only be a Unicode emoji, a Discord custom emoji that is animated, or whose name matches none of the six classic tapbacks, crosses to iMessage as its picture, while a static one named after a tapback (such as heart) still crosses as that tapback. Picture reactions need `media` in `FEATURES`, and without it a custom emoji crosses as the nearest classic tapback by name, or not at all. The bridge downloads the emoji from Discord's CDN and sends it as a native iMessage reply to the message that was reacted to, so the picture sits in that message's thread. An animated emoji arrives as a GIF that keeps moving, with its first frame sent instead when the GIF cannot be carried. The reply goes through BlueBubbles' multipart route (upload the file, then send it as the one part of a reply) because a plain attachment cannot carry a reply on Macs where the Private API attachment send fails. Several people reacting with the same custom emoji on one message produce one picture reply, and when the last of them removes the reaction in Discord, the bridge unsends that picture with BlueBubbles' unsend call, as it does for a deleted message. The picture stays in iMessage if more than 110 seconds have passed since it was sent (Messages allows two minutes), if `edits` is not in `FEATURES`, or if Messages rejects the unsend, and the bridge logs any rejection.

Emoji tapbacks need the bridge's patched BlueBubbles server, because the stock server rejects them. The patch is a minimal port of community pull requests 839 and 870 on the server and 68 and 78 on the Private API helper. It accepts one emoji as the `reaction` of `POST /api/v1/message/react`, with a leading minus to take it back, and it reports `associatedMessageEmoji` on messages. The helper already sent emoji tapbacks without the patch. A server without the patch answers 400 "The selected reaction is invalid." In that case the bridge sends the nearest of the six instead, and it sends nothing when no tapback is near.

The second column lists examples, and similar emoji map the same way. Skin tones and variation selectors are ignored when the bridge looks for the nearest of the six.

Removing a reaction on Discord sends the removal of the same tapback, which is the emoji or the classic tapback name with a minus prefix. Reactions that become the same classic tapback share one record, so two custom emoji named heart and love produce one love, and the bridge removes it only when the last of those reactions is removed. An emoji tapback is recorded under its own emoji, and the bridge removes it once the last Discord person holding that emoji takes theirs back. The `tapbacks` record in `state.json` tracks both kinds.

iMessage allows one tapback per sender per message. Every Discord person acts as the bridge's single Apple ID, so a second emoji on the same message replaces the first one in iMessage, whichever Discord person sent it.

An iMessage tapback on a message that crossed becomes a reaction on the Discord message. A classic tapback becomes the fixed emoji in the last column. A free-choice emoji tapback arrives as `associatedMessageType` 2006 (added) or 3006 (removed) and becomes the same emoji as a bot reaction, read from `associatedMessageEmoji`. If the server does not report that field, the bridge reads the emoji from the tapback's text ("Reacted X to ..." or "Removed X from ..."), and if neither works, the reaction shows as a smiling face. The reaction is removed once the last iMessage person holding it has taken theirs back, and the `reactors` record in `state.json` tracks who holds each one.

A message that crossed as text plus a picture is several iMessages (the label message and its attachments), and a tapback on any of them lands on the one Discord message. The link map stores several iMessage guids per Discord message and marks one as primary, and the first attachment is the primary for replies. The bridge reads the classic tapback type from either BlueBubbles' words or Apple's numbers in `associatedMessageType`, and the target from `associatedMessageGuid` (`p:0/GUID` or `bp:GUID`).

iMessage shows the bridge's Apple ID as the reactor, and Discord shows the bot, so neither side sees who reacted. Reactions by bots are ignored.

### The link map

The link map pairs each Discord message id with its iMessage guids in both directions. One Discord message can map to several iMessages, such as its text and each file. The map is saved in `state.json` under `links` and forgets the oldest entries when full. When Messages splits a link into a separate bubble, a tapback on that bubble counts as a reaction on the Discord message that carried the link. A tapback is logged and skipped if the bridge cannot find its Discord message.

### Typing

Typing crosses only when `FEATURES` includes `typing`. The bridge connects to BlueBubbles' socket.io endpoint through the same URL and Access headers and listens for typing-indicator events in the bridged chat. While someone types in iMessage, the Discord channel shows the bot typing, refreshed every 8 seconds and cleared when that person's message arrives or the typing stops.

When someone starts typing in the bridged Discord channel, the bridge calls BlueBubbles `POST /api/v1/chat/{guid}/typing` to show typing in the group, and sends `DELETE` to the same path when the message is sent or after a short idle. Typing into iMessage needs the BlueBubbles Private API.

The BlueBubbles server closes the typing socket about once a minute, so drops are routine. They come from the server and happen on the local network as well. The bridge reconnects after 200 ms to 2 seconds, logs each drop quietly, and rebuilds the socket if it stays down for 45 seconds. Every 10 minutes it logs one summary line with the number of drops, the share of time the socket was up, the longest gap, and the last reason. Typing events during a gap are lost and are not retried.

### Media

Attachments, picture stickers, Lottie stickers, forwarded files, and GIF links cross only when `FEATURES` includes `media`. Every attachment is converted to fit its destination before the bridge falls back to a note or a link. Conversion lives in `src/media.mjs` and uses ffmpeg.

With `media` on, a pasted Discord CDN link to a picture, GIF, or video crosses to iMessage as an attachment. The bridge downloads from known HTTPS media hosts for Discord and the supported GIF services, checks each redirect, and stops a download at 90 MiB or the remaining upload budget for that message. Files it cannot carry cross as links, and unavailable Lottie stickers cross by name.

Going to iMessage (`forImessage`), WebP and AVIF still pictures become PNG, and animated WebP and APNG become GIF so they keep moving. Other Ogg and Opus audio becomes MP3 (voice messages are described below), and WebM and MKV video become MP4 (H.264 with AAC). Files iMessage already opens pass through unchanged. If a conversion fails, the bridge sends the original file. The size limit sent to BlueBubbles is 90 MB.

When `FEATURES` includes `media`, voice messages cross natively in both directions. A Discord voice message (one with the voice message flag, or an attachment that carries a waveform) is converted with ffmpeg to Opus in a CAF file named `Audio Message.caf`, the form Messages uses for its own recordings, and is sent through the BlueBubbles attachment endpoint with `isAudioMessage` set, so iMessage shows it as a voice message instead of a file. Other Ogg and Opus audio still becomes an MP3, and if the conversion fails, the file is sent as before. In the other direction, the bridge downloads a message that BlueBubbles marks `isAudioMessage` in its original form (BlueBubbles' converted copy is AAC in an MP4 wrapper that is mislabeled MP3 and does not play inline in Discord), re-encodes it to Ogg Opus at 48 kHz mono and 32 kbit/s, and posts it through the Chat Bridge webhook with Discord's voice message flag, its length, and a 256-bar waveform computed from the audio, under a webhook name that shows who spoke. Because a Discord voice message cannot carry text or other files, any words or files in the same iMessage post go first as their own message, and the voice message follows. If the voice message cannot be converted or is over the upload limit, it crosses as an ordinary audio file with a corrected name and type.

Discord serves a Lottie sticker's animation as JSON at `https://cdn.discordapp.com/stickers/<id>.json`. The bridge downloads that JSON, renders at most 100 frames with rlottie-python (`tools/lottie_frames.py`, run by the interpreter in `LOTTIE_PYTHON`), and assembles a looping transparent GIF with ffmpeg, sent as an attachment named after the sticker. It tries 320 pixels wide at 20 frames per second, then 240 at 15, then 160 at 12, and stops at the first GIF that fits the 8 MB iMessage limit. If rendering or conversion fails, the sticker crosses as `[sticker: name]`, and the raw JSON is never sent.

Going to Discord (`forDiscord`), files are sized to the server's upload limit for its boost level, kept 5 percent under:

| Boost tier | Upload limit |
| --- | --- |
| 0 and 1 | 10 MB |
| 2 | 50 MB |
| 3 | 100 MB |

iPhone MOV and HEVC video become H.264 MP4 that plays in a browser. A video over the limit is re-encoded in up to three passes: crf 26 at 1280 wide, then a bitrate aimed at the limit at 960 wide, then the same at 640 wide. An oversize picture is scaled down to JPEG, an oversize GIF becomes a looping MP4 that Discord plays inline, and oversize audio becomes 64 kbit/s MP3. BlueBubbles returns converted files under their old names, such as a JPEG named `.HEIC` or an MP3 named `.caf`, so the bridge corrects the name and type from the file's first bytes. If nothing fits, or Discord answers 413, the Discord post names the file in a note. iMessage hands over animated GIFs without the loop marker, so Discord would play them only once. The bridge adds the marker to every GIF it posts to Discord, or changes an existing repeat count to forever, without re-encoding the file, and a GIF that is too large still becomes a looping MP4. Stickers from iMessage arrive as HEIC files that store transparency as a second image, and the JPEG that BlueBubbles converts them to turns the transparent area black. For any attachment BlueBubbles flags as a sticker, the bridge downloads the original HEIC, merges the color and transparency images with ffmpeg, and posts a PNG that keeps its transparency, falling back to the JPEG copy and logging the failure if the conversion fails.

With `media` on, a link to Tenor, Giphy, Klipy, Gfycat, or Imgur crosses as a GIF in place of the address, since Discord shows these links as moving pictures. The bridge waits up to about 4.5 seconds for Discord to unfurl the link into an embed, takes the embed's clip, and converts it with ffmpeg to a looping GIF. The conversion starts at 480 pixels wide and 15 frames per second and steps down to smaller settings until the GIF is 12 MB or less. If no clip appears, the link crosses as written. If the GIF would be too large, the bridge sends the original MP4 instead.

For clips converted to GIF, ffmpeg builds a 256-color palette for each clip (palettegen with `max_colors=256` and `stats_mode=diff`) and applies it with `sierra2_4a` dithering and rectangle diff mode. The result has cleaner color than ffmpeg's default palette. If an animated custom emoji cannot be converted or sent as a GIF, the bridge sends its still PNG frame instead. A GIF from iMessage passes to Discord byte-identical, so its quality matches the source file.

### Edits and deletions

Edits and deletions cross only when `FEATURES` includes `edits`.

When a Discord message that crossed is edited, the bridge changes the iMessage it sent with a native iMessage edit (BlueBubbles `POST /api/v1/message/{guid}/edit`), which Messages marks as Edited. Messages allows edits for 15 minutes and up to five edits, so the bridge uses the native edit for 14 minutes and at most five times. After an edit it reads the message back. If Messages left the words unchanged or the edit window is over, the bridge sends the new words as a new message with the sender line `Name (edited): text`. Only text is edited, and a file already sent stays. An update that leaves the words the same, such as Discord adding a link preview, is ignored.

When a Discord message that crossed is deleted, the bridge unsends every iMessage it sent for it, the text and each file, with `POST /api/v1/message/{guid}/unsend`. Messages allows an unsend for two minutes, so after 110 seconds the bridge sends `Name deleted a message in Discord` instead. Bulk deletes are handled the same way. Deleting the bridge's webhook post of an iMessage changes nothing in iMessage.

iMessages reach Discord as webhook posts, so an iMessage edit updates the webhook post with the new words, and an iMessage unsend deletes the webhook post. A tapback or a message the bridge sent itself never counts as an edit.

BlueBubbles has no push event for these changes that the bridge uses, so every third poll (about every nine seconds at the default 3 seconds) the bridge re-reads the last 20 minutes of messages and compares each one with what it has already applied. A message with an edit date and text is an edit. A message with an edit date, no text, and no parts left, or one with a retraction date, is an unsend. Each change is applied once and waits in the queue behind earlier messages.

The state file keeps edit and delete records under `texts`, `edited`, and `retracted`, bounded, with the oldest forgotten first. A Discord error that cannot change on retry, such as a post that was already deleted or a refused edit, ends the attempt and is logged. Connection errors and rate limits retry like other sends.

### Features

The `FEATURES` environment variable turns on the parts of the bridge beyond plain text. It takes a comma-separated list of any of `reactions`, `replies`, `typing`, `media`, `edits`, and `mentions`. When `FEATURES` is unset or empty, the instance bridges text only.

| Feature | What it turns on |
| --- | --- |
| `reactions` | Relaying of tapbacks and Discord reactions |
| `replies` | Native iMessage replies and the gray quote line on iMessage replies |
| `typing` | Relaying of typing in both directions, over the typing socket |
| `media` | Attachments, picture stickers, Lottie stickers, forwarded files, and GIF links |
| `edits` | Relaying of edits and deletions in both directions |
| `mentions` | Turns Discord mentions into native iMessage mentions and iMessage mentions into Discord pings, and registers `/link`. See [Mentions](#mentions). |

Text and standard emoji (ordinary Unicode characters) always cross in both directions, whatever `FEATURES` says. Custom Discord emoji in text stay as `:name:`. The `/name` command also works whatever `FEATURES` says.

When a feature is off, the bridge falls back to text:

- Without `reactions`, a tapback or Discord reaction is not relayed, and the bridge logs that it skipped it.
- Without `replies`, a Discord reply goes to iMessage as the text `Name (replying to Other: "snippet"): text`, and an iMessage reply posts to Discord with no quote line.
- Without `typing`, typing is not relayed in either direction and the typing socket is not opened.
- Without `media`, an attachment, picture sticker, or forwarded file is not carried. One plain bracketed line says what was sent and where to see it, for example `[sent a picture - view it in Discord]` going to iMessage, `[sent 2 videos - view it in iMessage]` going to Discord, or `[sent 2 attachments - view it in Discord]` when kinds are mixed. A Lottie sticker crosses as `[sticker: name]`.
- Without `edits`, edits and deletions on either side are not relayed.

`INSTANCE_NAME` is an optional label for the instance. At startup the bridge logs `bridge ready as <bot>; channel <name>; features: <list or text only>`, so the log shows what each instance has turned on.

### Instances

Each running instance bridges one Discord channel and one iMessage group. It keeps its own folder, settings file, and data folder, so each instance has its own `state.json`. Two instances never share a channel, a group, or a state file. The same Discord bot token can serve several instances, and each instance answers `/name` only in its own bridged channel.

### Trusted webhook apps

The bridge ignores messages from bots and webhooks, with one exception: webhook posts from apps listed in `TRUSTED_WEBHOOK_APPS` count as the person's own messages. Some Discord apps delete a member's message that contains a typed `:emoji:` and repost it through a webhook with the emoji itself in place of the shortcode. The NQN emoji app (Discord application id 559426966151757824) works this way. `TRUSTED_WEBHOOK_APPS` takes a comma-separated list of Discord application ids and is empty by default. If members of your server use an app like this, add its id.

When a person's message contains a `:name:` shortcode, the bridge waits up to 2.5 seconds and checks whether Discord deleted the original (error code 10008). If Discord deleted it, the bridge skips the original, so only the repost crosses, and it crosses once.

### What does not cross

Only messages written by people cross. The bridge ignores bot and webhook messages from Discord, except webhook posts from apps listed in `TRUSTED_WEBHOOK_APPS` (see Trusted webhook apps). Its own iMessage sends are marked sent-by-me and skipped during polling, so nothing echoes. Only default and reply message types cross, so joins, pins, and similar system messages stay in Discord. Polls and threads do not cross, and edits and deletions cross only when `FEATURES` includes `edits`. A reaction crosses only if it maps to one of the six tapbacks, and a Lottie sticker crosses as a picture only when `media` is on.

## Reliability

Each direction has one ordered queue, so messages arrive in the order they were written.

The state file holds a saved position for each direction: the last Discord message id, and the last iMessage timestamp in milliseconds. A position moves only after the other side has accepted the message. A restart, a dropped connection, or an outage on either side makes messages late without losing them. The state file also keeps recently crossed message keys, so a message that comes back in an overlap crosses once.

On the Discord side, the bridge runs a catch-up on startup, whenever the gateway resumes or reconnects, and every 5 minutes. It asks Discord for everything after the saved position in pages of 100 and sends the missed messages in order. On the iMessage side, every poll asks BlueBubbles for everything after the saved timestamp, in pages, so a long outage is recovered in full as soon as BlueBubbles answers. iMessage tapbacks sent during an outage are caught up the same way and relayed as native reactions. Discord reactions made while the bridge was offline are lost unless the gateway replays them on resume.

A failed send is logged and retried after 2 s, 5 s, and 15 s, then every 60 s for as long as the other end stays unreachable. When the other end rejects a message outright with HTTP 400, 404, 413, or 422, the bridge drops it after 3 attempts so it cannot block the queue. The container logs show the failed attempts and when BlueBubbles responds again. The [optional reporting setup](../INTEGRATION.md#optional-bridge-reporting) describes how to forward these notices.

The first run starts from the current moment and does not replay history. If the state file goes missing later, the Discord position restarts at the newest message and the iMessage position at the current time.

## Configuration

Settings are environment variables, normally kept in `.env` beside the compose file. See `.env.example` for the full list.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | | Token of the Discord bot |
| `DISCORD_CHANNEL_ID` | yes | | The bridged text channel |
| `BLUEBUBBLES_URL` | yes | | Direct BlueBubbles server or tunnel address. REST requests do not follow redirects. |
| `BLUEBUBBLES_PASSWORD` | yes | | BlueBubbles server password |
| `BLUEBUBBLES_ACCESS_ID` | with Access | | Cloudflare Access service token ID. Set it with `BLUEBUBBLES_ACCESS_SECRET`, or leave both empty for a direct connection. |
| `BLUEBUBBLES_ACCESS_SECRET` | with Access | | Cloudflare Access service token secret |
| `IMESSAGE_CHAT_GUID` | yes | | BlueBubbles guid of the bridged group chat |
| `WEBHOOK_NAME` | no | `Chat Bridge` | Name of the Discord webhook that posts iMessage messages |
| `WEBHOOK_AVATAR_FILE` | no | Discord default | Image path inside the container for a newly created webhook, for example `/data/avatar.png` |
| `POLL_MS` | no | `3000` | iMessage poll interval in milliseconds |
| `STATE_FILE` | no | `/data/state.json` | Saved positions, recent keys, link map, reactors, and edit records |
| `MEMBERS_FILE` | no | `/data/members.json` | Address to display name map |
| `DISCORD_NAMES_FILE` | no | `/data/discord-names.json` | Discord user ID or username to display name map, written by `/name` |
| `FEATURES` | no | empty | Comma-separated list of extra parts to bridge, from `reactions`, `replies`, `typing`, `media`, `edits`, and `mentions`. Unset or empty means text only. |
| `LINKS_FILE` | no | `/data/links.json` | Discord-to-iMessage links written by `/link` |
| `INSTANCE_NAME` | no | `bridge` | Label for this instance. |
| `TRUSTED_WEBHOOK_APPS` | No | | Comma-separated Discord application ids whose webhook posts count as people's own messages. |
| `LOTTIE_PYTHON` | no | `python3` | Python interpreter with rlottie-python that renders Lottie stickers. The image sets it to `/opt/lottie/bin/python`. |

### Data files

The `./data` folder is mounted at `/data` and holds the following files. Git and the Docker build context exclude this folder because it can contain chat content and addresses.

- `state.json` holds the positions, recent keys, the link map (`links`), the reaction holders (`reactors`), and the edit and delete records (`texts`, `edited`, `retracted`). The bridge writes it atomically.
- `members.json` is a JSON object mapping address to display name, for example `{"+15555550100": "Display Name"}`.
- `discord-names.json` is a JSON object mapping a lowercase Discord user ID or username to the name iMessage readers see. `/name` writes it.
- `links.json` is a JSON object mapping a Discord user ID to an iMessage address. `/link` writes it, and the bridge reads it first when matching a mention to a person.

The name files can also contain `display:` keys written by self-service commands. These entries change the name shown in messages and are excluded from short-name mention matching.

The container runs as the unprivileged `node` user, so that user must be able to write to the data folder.

## Discord setup

1. Create a bot application, set it to private, and turn on the Message Content intent. That intent is privileged. The bridge also uses the Guild Messages, Guild Message Reactions, and Guild Message Typing intents, which need no toggle.
2. Invite the bot to the server with the `applications.commands` scope and these permissions on the bridged channel: view channel, send messages, read message history, attach files, and manage webhooks.
3. Keep Manage Webhooks on the bridged channel. The bot lists webhooks at every startup to find the one named by `WEBHOOK_NAME` (default "Chat Bridge"), and it creates the webhook if missing. A new webhook uses Discord's default avatar when `WEBHOOK_AVATAR_FILE` is unset.
4. On startup the bot also registers `/name` in the guild. If Discord refuses with error 50001, the log says to re-invite the bot with the `applications.commands` scope.

## Running it

In `bridge/`, start the service with:

```sh
docker compose up -d --build
```

### Upgrading an existing instance

Before replacing the old Compose file, run `docker compose stop family-bridge` against the old configuration if it uses the `family-bridge` service. If the new file is already in place, run `docker compose down --remove-orphans` in the same Compose project before starting `chat-bridge`. Keep the same `./data` mount. Set `WEBHOOK_NAME` to the existing webhook name before starting the new service, for example `WEBHOOK_NAME=Family Bridge`, so the bridge can still edit old posts. If remote reporting is configured, preserve the existing event identity using the [optional reporting setup](../INTEGRATION.md#optional-bridge-reporting).

The Dockerfile builds on `node:26-slim` (Debian) and installs ffmpeg, python3, and python3-venv with apt. It creates a virtualenv at `/opt/lottie`, installs `rlottie-python` and `pillow` into it with pip, and sets `LOTTIE_PYTHON` to `/opt/lottie/bin/python`. The rlottie wheel is built for glibc, so the image cannot use Alpine. The image copies in the `tools/` folder, runs `npm install --omit=dev`, and starts `node src/index.mjs` as the `node` user. The compose file uses `restart: unless-stopped`. Read logs with `docker compose logs`. A healthy start logs "discord catch-up (startup) done", "listening for iMessage typing", and "bridge ready as <bot>; channel <name>".

### Source layout

| File in `bridge/src` | Contents |
| --- | --- |
| `index.mjs` | Wiring, Discord events, startup |
| `sync.mjs` | The two sync directions and catch-up |
| `support.mjs` | State file, optional notification relay, ordered retry queue |
| `format.mjs` | Name mapping, message formatting, tapback parsing, dedupe set, link map, reactor tracker, reply quote, lone custom emoji helper, Discord emoji to tapback map |
| `media.mjs` | Attachment conversion with ffmpeg |
| `bluebubbles.mjs` | BlueBubbles REST client |
| `identity.mjs` and `names.mjs` | Command permissions, link verification, and the name and link files |
| `people.mjs` | Matching Discord members to iMessage addresses for mentions, using links, shared short names, and member search |
| `socketwatch.mjs` | Typing socket bookkeeping |

`bridge/tools/lottie_frames.py` renders a Lottie JSON to PNG frames. Tests live in `bridge/tests`.

## Limits

- Each running instance bridges one Discord channel and one iMessage group.
- All iMessage-bound text comes from one Apple ID, so people in the group see names as text prefixes.
- Reactions show the bridge's Apple ID in iMessage and the bot in Discord, so neither side sees who reacted. BlueBubbles can send only six tapbacks, so a Discord reaction crosses as the nearest of the six, and an emoji that fits none of them does not cross.
- Threads, polls, and Discord system messages do not cross. Edits and deletions cross only when `edits` is on. An iMessage edit older than the 20-minute look-back window is missed, and so is any edit made while the bridge is down for longer than that. Lottie stickers cross as `[sticker: name]` when `media` is off or rendering fails.
- Typing into iMessage needs the BlueBubbles Private API. An iMessage typing bubble cannot carry a name, and group chats show none. Discord shows only the bot typing, so neither side sees who is typing.
- BlueBubbles `after` queries work by timestamp, so the recent-keys set is what keeps two iMessages with the same millisecond from being skipped or doubled.
