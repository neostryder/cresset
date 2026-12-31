# Cresset integration guide

## What Cresset is

Cresset collects alerts and questions from tools and agents and routes them to the owner's channels: Telegram, Discord (through a signed adapter), Web Push, iMessage, email, desktop toasts, and Microsoft Teams. It runs as a Cloudflare Worker with one Durable Object, the Hub, which stores everything in SQLite. The owner decides where each kind of event goes in one console, so a tool posts to Cresset and the owner's rules handle delivery.

An event is an alert with a tier from 1 to 5: 1 critical, 2 error, 3 warning, 4 info, and 5 transactional. A decision is a question with two to eight options. The owner answers it in Telegram, the console, or a push notification, and the tool that asked reads the answer later.

The same guide is served three ways: as a console page, as the MCP resource `cresset://docs/integration`, and through the `cresset_docs` tool.

## Local configuration

The tracked `wrangler.jsonc` holds placeholders. Copy it to `wrangler.local.jsonc` and put the deployment settings in the copy. Git ignores the local config, and CI rejects it if tracked. Store credentials in Wrangler secrets for deployment or an ignored `.dev.vars` or `.env` file for local development.

`pnpm dev` and `pnpm deploy` use `wrangler.local.jsonc` when present and otherwise use `wrangler.jsonc`. An explicit `--config` or `-c` takes precedence. Each configuration file must contain the whole configuration. Deployment stops before running Wrangler if the selected configuration still uses the example values.

Set `routes[0].pattern` to the hostname that should reach this Worker, for example `cresset.example.com`. Set `CF_ACCESS_TEAM_DOMAIN` to the Cloudflare Access team domain, for example `example.cloudflareaccess.com`. Set `CF_ACCESS_AUD` to the Access application audience tag, which is 64 hexadecimal characters. Set `PUBLIC_ORIGIN` to the public `https://` origin of this Worker, for example `https://cresset.example.com`. The Hub uses a stored request origin first, then `PUBLIC_ORIGIN`, then `https://cresset.example.com`, when it builds a console link or a file URL. Set `VAPID_SUBJECT` to a `mailto:` address for web push, for example `mailto:admin@example.com`. The Hub uses that value when it starts with `mailto:`, and otherwise uses `mailto:admin@example.com`.

## Agent quick start

Cresset routes alerts through the owner's configured channels, including Telegram, Discord, BlueBubbles iMessage, Web Push, Windows and macOS notifications, email, and Microsoft Teams. Call cresset_channels to check available channels and cresset_route_preview to see where a particular event goes. Call cresset_status first to see your scope and the name Cresset knows you by. To report something, call cresset_notify with a title of up to 120 characters, a description of up to 1000, and a severity from critical to transactional, where info is the default. Posts from you with the same host, component, and class merge into one open event with a count. To get a human decision, call cresset_ask with a project, a title, and two to eight options, and set external_ref so a retry does not ask the owner twice. Read the answer later by passing the returned id to cresset_get_event. An agent token can also list, acknowledge, snooze, resolve, and investigate events from every source. You cannot change routing directly: test your edits with cresset_route_preview, then send the same changes to cresset_route_propose, and the owner approves or rejects them in the console. Never put credentials in event text. Call cresset_docs for the full guide.

## Connect

The MCP endpoint is `https://cresset.example.com/mcp`. It speaks Streamable HTTP and is stateless: every call is an independent POST with no session. Authenticate with an `Authorization: Bearer <token>` header.

A request without a token, or with a revoked or unknown one, gets HTTP 401. A token whose scope does not allow a tool gets HTTP 403 for that call, and tools outside the scope do not appear in the tool list.

Scripts that call the REST API or the MCP endpoint over HTTP need to send their own `User-Agent` header. Cloudflare blocks the default Python urllib agent (`Python-urllib/3.x`) with error code 1010.

The commands in this guide use POSIX shell syntax. For Claude Code, add this block to the `.mcp.json` of the project:

```json
{
  "mcpServers": {
    "cresset": {
      "type": "http",
      "url": "https://cresset.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${CRESSET_CLAUDE_TOKEN}"
      }
    }
  }
}
```

Claude Code expands `${CRESSET_CLAUDE_TOKEN}` from its environment when it loads `.mcp.json`, so the token never lands in the file, and Claude Code fails to parse the config when the variable is unset. Set the variable from the secret store in the shell profile or launcher that starts Claude Code. Avoid `claude mcp add --header "Authorization: Bearer $CRESSET_CLAUDE_TOKEN"` for the token: the shell expands the variable before Claude Code runs, so an unset variable saves the header `Bearer ` with no token, and no error appears until the first call gets a 401.

For Codex, add this table to `~/.codex/config.toml`:

```toml
[mcp_servers.cresset]
url = "https://cresset.example.com/mcp"
bearer_token_env_var = "CRESSET_CODEX_TOKEN"
```

For Hermes, add a `cresset` entry under the `mcp_servers` key of `config.yaml` in the Hermes home (for example `~/.hermes/config.yaml`):

```yaml
mcp_servers:
  cresset:
    url: "https://cresset.example.com/mcp"
    headers:
      Authorization: "Bearer ${CRESSET_HERMES_TOKEN}"
```

Hermes replaces `${CRESSET_HERMES_TOKEN}` in `url` and `headers` with the value from its process environment or from the `.env` file in the Hermes home (`~/.hermes/.env`), so the token stays out of `config.yaml`. If the variable is unset, Hermes raises an error that names it and does not connect, instead of sending the literal placeholder and getting a 401 from the server.

The token value never goes in a config file or a chat. Config names an environment variable, and the secret store fills it.

The owner mints tokens with the admin token. `POST /v1/sources` with `{"name": "<name>", "scope": "agent"}` creates an agent-scope source, and leaving out `scope` creates a send-scope one. A local helper script, kept out of the repo because it names the owner's secret store, can call this and store the token as `CRESSET_<NAME>_TOKEN`, with the name upper-cased and dashes turned into underscores, without printing it. A token is shown once, and the server keeps only its SHA-256 hash. The owner revokes a token with `DELETE /v1/sources/<name>`, and it stops working at once. Agents cannot mint or revoke tokens.

A source can be marked owner-only, and Cresset stores every event from an owner-only source with scope `owner`, whatever `scope` the sender puts in the event, so those events skip every shared channel (a channel whose audience is shared, such as a Discord channel). Cresset accepts the event and returns the usual response. The flag fits sources that carry private or student data. The owner sets it when minting by adding `"owner_only": true` to the `POST /v1/sources` body, and changes it later with `POST /v1/sources/<name>/owner-only` and a body of `{"owner_only": true}` or `{"owner_only": false}`. A change applies to events that arrive after it, and events already stored keep their scope. `GET /v1/sources` returns every source with `name`, `scope`, `owner_only`, `budget_per_day`, and `disabled_at`, which is set when the source was revoked. All three calls need the admin token, and an agent or send-scope token gets 401.

The console copy of this guide is at `/console/docs`, behind Cloudflare Access, and `/docs` redirects there. The raw Markdown is at `/console/docs.md`.

## Token scopes

Every token has one of three scopes.

| Scope | What it can do | Tools |
| --- | --- | --- |
| send | Post events and decisions. It cannot read events, see routing, or change anything. Every existing source token has this scope. | cresset_notify, cresset_ask, cresset_docs |
| agent | Everything send can, plus reading events and decisions across all sources, acknowledging, snoozing, resolving, requesting investigations, reading channels, routes, and health, previewing routing, and proposing routing changes. | All tools |
| admin | The owner's own token. Admin has no source name to attribute posted events to. | All tools except cresset_notify and cresset_ask |

Writing rules directly, minting sources, and revoking sources happen only in the console, behind Cloudflare Access, or with the admin token on the REST API. An agent token cannot do them, and MCP has no tool for them.

The Hub checks scope again on its own REST routes, so a client that skips MCP gets the same limits.

Events posted with an agent token carry the agent's name as their source. Acknowledgments, snoozes, and resolutions made by an agent are recorded as `agent:<name>`.

## Tools

Each tool returns JSON as text. A failed call returns an MCP tool error with the Hub's error code and HTTP status.

| Tool | Scopes | What it does |
| --- | --- | --- |
| cresset_notify | send, agent | Post an event. |
| cresset_ask | send, agent | Post a decision for the owner to answer. |
| cresset_list_events | agent, admin | List events newest first, across all sources. Narrow the list with `source` and `since` (an ISO 8601 time that returns events last seen at or after it). |
| cresset_get_event | agent, admin | Read one event or decision by id, optionally with its investigation packet. |
| cresset_ack | agent, admin | Mark an event seen. It stays stored. |
| cresset_snooze | agent, admin | Keep an event quiet for a number of minutes. |
| cresset_resolve | agent, admin | Close an event with a resolution note. |
| cresset_investigate | agent, admin | Queue an investigation request. |
| cresset_status | agent, admin | Show your identity, delivery health, routing version, and pending proposals. |
| cresset_channels | agent, admin | List channels without their settings. |
| cresset_integrations | agent, admin | Read registered senders, their modes and activity, the default mode, and recent sources that have no registry entry. |
| cresset_automation | agent, admin | Returns automation settings, defaults, and status (next report, last canary result, evening digest, open watches) read-only; edits need an admin token in the console. |
| cresset_routes | agent, admin | Show the default route, routes, rules, version, and pending proposals. |
| cresset_route_preview | agent, admin | Show where an event would go, optionally with proposed changes applied. |
| cresset_route_propose | agent, admin | Ask the owner to change routing. |
| cresset_docs | send, agent, admin | Return this guide. |

There is also one MCP resource, `cresset://docs/integration`, which holds this guide as Markdown.

`cresset_notify` needs `title` (max 120 characters) and `description` (max 1000). The optional fields are:

- `severity`: 1 to 5, or critical, error, warning, info, transactional. Default info.
- `host`: default "mcp".
- `component`: default "agent".
- `class`: default "notice".
- `kind`: alert, triage, moderation, digest, status, or notice. Default notice.
- `scope`: owner, admins, or community. Default owner.
- `category`: health, job, usage, decision, digest, community, workitem, presence, security, or local.
- `project`, `repo`, `next_step`, `link`, `fingerprint`, `thread_key`, and `interrupt`.
- `body`: up to 8000 characters.
- `recovers` and `recovers_class`: see Recoveries below.

Events with the same source, host, component, and class, or with the same fingerprint, merge into one open event with a count. The result gives the event id, its tier, `deduped` to say whether it merged, whether it was delivered, and which rule and route applied.

### Recoveries

A sender that notices a problem has ended posts a recovery instead of a new warning. Set `recovers` to up to 10 fingerprints of this source's earlier events, or `recovers_class` to up to 10 classes that the source posted for the same host and component. Cresset resolves each matching open, acknowledged, or snoozed event with the note "Recovered: <title>", edits its Telegram message, and stores the recovery event already resolved, so a recovery never notifies and never opens a new alert. The result carries `recovery: true` and the ids it resolved. A recovery that matches nothing is still stored, resolved. The client kit takes `--recovers FINGERPRINT` and `--recovers-class CLASS`, each repeatable.

Repeats of one open alert never notify again on their own: the count grows and the Telegram message is edited. An open warning or worse that nobody acknowledges is re-sent after 6 hours, then after 12 hours, a day, and so on, no more than weekly. A source that sends more than four times the flap threshold of alerts inside the flap window, whatever their component or class, is collapsed into one summary the same way a single flapping group is.

`cresset_ask` needs `project`, `title`, and `options`, a list of 2 to 8 objects shaped `{id, label}`. Optional fields are `description`, `external_ref`, `expires_at`, `default_option` with `default_at`, and `allow_text`. A retry with the same `external_ref` returns the same decision instead of asking twice. The default option applies at `default_at` if nobody has answered. `allow_text` defaults to true, which lets the owner answer in free text. The call returns the decision id, and `cresset_get_event` with that id returns the answer.

An option's `emoji` (up to 16 characters) names the reaction or tapback that picks that option, and if no option names one, thumbs up or a heart picks the first option and thumbs down picks the second. Any other emoji picks nothing, and so does an emoji that two options share. `urgent` is a boolean, default false, that sends the iMessage step at once instead of after the wait. `escalate_min` sets that wait for this question in whole minutes from 0 to 1440, for example `30`, where 0 means never and leaving it out uses the owner's setting (15 minutes unless changed on the console Automation page).

A new decision goes to Telegram and to the owner's Discord direct messages at the same time, and the Discord message has a button per option plus the default reactions, so the owner can answer by button, reaction, or Reply. If the decision is still open after the wait, or at once when `urgent` is set, Cresset sends one iMessage that lists each option with its number and tapback. The owner answers it with a tapback on that message, a threaded Reply, or a typed number or option word, and a typed answer with no Reply applies to the newest question the iMessage step has sent. Cresset skips the iMessage step when its time would fall after `expires_at`, when the setting is off, or when there is no iMessage channel, and the decision log records the reason. The first answer from any channel settles the decision and replaces the Discord buttons with that answer, and if the iMessage step went out, the owner's thread gets a short "Handled" note so no message is left waiting. Only the owner's own accounts and address can answer, and Cresset sends the answer to a decision's `callback_url` whichever channel gave it, with `answered_by` set to `discord`, `telegram`, `imessage`, `default`, or `admin`.

To ask a question over iMessage alone, set `only` to `"imessage"` when you post it to `/v1/decisions`. Cresset sends it at once as one short iMessage with the project and question, the numbered options with their tapbacks, and the question's ID line. It sends no Telegram message, Discord direct message, or push notification, and leaves the question out of the weekly summary of open decisions. The question still appears in the console, and the flood and duplicate holds still apply. If no iMessage channel is enabled, the call returns status 409 with the error `no_channel` and nothing is saved. After any iMessage answer, to any question, Cresset sends the owner one short iMessage confirming the answer it recorded.

To make iMessage the rule for every question, the owner can turn on the automation setting `decisions.imessage_only`, a checkbox on the console's Automation page that is off by default. While it is on and an iMessage channel is enabled, Cresset handles each new question like an `only: "imessage"` one: it sends one short iMessage at once, skips Discord direct messages, Telegram, and push, and leaves the question out of the weekly summary of open decisions. The question still appears in the console. If the first attempt to send the iMessage fails, Cresset posts the question to Telegram so it can be answered there. While the setting is on, that fallback also covers questions whose caller set `"only": "imessage"`. With no enabled iMessage channel, the setting does nothing and questions go out the usual way.

A decision with no answer by its `expires_at`, which defaults to 24 hours after the `cresset_ask` call, is marked overdue once, and Cresset edits the original Telegram message to say so without sending a new message, playing a sound, or repeating. The owner can still answer an overdue decision at any time, and the only reminder is one silent Telegram message each week that lists every open decision and is skipped when none are open. Cresset holds a decision back from Telegram and push notifications when its source has already sent 5 decisions to Telegram in the last hour, or when the same source still has an open decision with the same title and description. A held decision is still saved and stays open, appears in the weekly summary and the console, and can be answered there or through the API. The call for a held decision returns status 201 with `delivered: false` and a `held` field set to `flood` or `duplicate`. If your tool or agent cannot wait for a person, set `expires_at` and a `default_option` with `default_at`.

`cresset_list_events` takes optional `state` (open, investigating, acked, snoozed, resolved), `max_tier`, and `limit` (1 to 200, default 25). `max_tier` 2 returns tiers 1 and 2.

`cresset_get_event` returns one event by id, or a decision when the id came from `cresset_ask`. With `packet: true` it returns the investigation packet for an event: the history of the same fingerprint, recent deliveries, and investigations.

`cresset_snooze` takes `minutes`, from 1 to 10080 with a default of 60. `cresset_resolve` takes a `resolution` note. `cresset_investigate` returns the existing request if one is already active for the event.

`cresset_status` reports your scope and name, delivery health (whether Telegram and the adapter are configured, pending and failed outbox counts, the last digest, a summary of the last 24 hours, and muted sources), the saved routing version with counts, and the number of pending routing proposals.

`cresset_channels` lists each channel's id, name, kind, audience (owner or shared), enabled flag, and ready flag.

`cresset_route_preview` shows which rule, route, and channels an event would get, with quiet hours and muted sources applied. Describe an event by hand with source, host, component, class, kind, scope, tier, project, category, and has_body, or pass `event_id` to replay a stored event. `at` sets the moment used for quiet hours. Pass `changes`, the same list `cresset_route_propose` takes, to preview with a proposal applied. A preview saves nothing.

## Routing proposals

An agent never writes rules. It proposes edits, and the owner decides. `cresset_route_propose` takes `label` (max 80 characters), an optional `rationale` (max 1000), and `changes`, a list of 1 to 20 edits. Cresset applies the edits to a copy of the saved rules and validates the result with the same checks a manual save uses. If the result does not validate, the call fails at once with the issues, and nothing is stored. If it validates, the proposal waits in the console.

Each edit has an `op`:

- `upsert_rule`: `rule` with id, name, enabled, match, route, and options. Optional `position`, zero-based, places it in the list.
- `remove_rule`: `id`.
- `upsert_route`: `route` with id, name, hold, steps, and fallback.
- `remove_route`: `id`.
- `set_default_route`: `id`.
- `set_channel_enabled`: `id` and `enabled`.

Channels themselves, channel settings, tokens, and sources cannot be proposed.

A rule's `match` can use source, host, component, class, and project as patterns, plus kind, scope, category, tier_min, tier_max, and `has_body`, a boolean where `true` matches only events that have a body and `false` matches only events that have none. The most specific matching rule wins, and ties go to the earlier rule in the list. A route lists `steps` and a `fallback` list, which is used when a step cannot send. Each step is a channel id with an optional `if_body` and an optional `silent` boolean that defaults to false. On a Telegram or owner DM (`discord_dm`) step, `silent: true` delivers the message without a sound or buzz, and other channel kinds ignore it. Tier 1 events also ignore `silent`, so a critical event always buzzes. `hold: true` keeps the event for the digest.

The owner sees pending proposals on the Routing page of the console, with who proposed, the label, the rationale, and one plain sentence per edit. Approve applies the edits to the rules as they stand at that moment and saves a new version labeled "Proposal: <label>". It goes through the same save path as a manual edit, so it appears in version history and can be undone. Reject applies nothing. If the saved rules changed so the edits no longer fit, the proposal is marked failed and the owner is told, and the agent needs to propose again. When push is on, a new proposal also sends the owner a push notification.

An agent can have 10 pending proposals, and 50 can wait in total. Past either limit the call returns `too_many_pending` with HTTP 429. A proposal that changes nothing returns `no_change`, and one that names something that does not exist returns `unknown_target`. Both are HTTP 422, as is `invalid`.

Call `cresset_route_preview` with the same `changes` before proposing, so the proposal the owner sees has been tested. An example `changes` list:

```json
[{"op":"upsert_rule","position":0,"rule":{"id":"backup-quiet","name":"Backup notices to digest","match":{"source":"backup-agent","tier_min":4},"route":"digest"}}]
```

The route id `digest` must exist in the saved routing. Read the ids in use with `cresset_routes`.

The `discord_dm` channel kind is an owner-audience channel with config `{"recipient": "<label>"}`, where the label defaults to the value of `DISCORD_RECIPIENT` (`owner`). It sends through the signed adapter as a POST with action `"dm"` and the fields `event_id`, `recipient`, `source`, `level` (`error`, `warn`, or `info`), `buzz` (true when the tier is 2 or lower), `tier`, `severity`, `project`, `title`, `body`, and `link`, signed with the same timestamp and signature headers as channel posts. Owner-scope events may use this channel because only the owner reads it. The channel delivers nothing until an adapter is configured and supports the `dm` action. The full contract is in `docs/adapters.md`, and a runnable example adapter is in `examples/adapter/`.

## More channels

Four more channel kinds deliver to the owner: `imessage`, `email`, `teams`, and `toast`. All four are owner-audience channels, so owner-scope events may use them, and no routing rule can send an owner-scope event to a shared channel. The console Channels page shows each channel's health (ok, failing, needs setup, or untested), the result of its last send, and a Test button that sends one test message through that channel. When delivery to a channel fails, Cresset falls back to the route's fallback list and the console shows the failure.

`imessage` sends plain text through the owner's BlueBubbles server, a macOS app that bridges iMessage. The recipient is always the owner's own iMessage address, and the channel cannot send to anyone else. It sends text only, with no attachments, SMS, or voice. The Worker needs `BLUEBUBBLES_URL` (the server address), `BLUEBUBBLES_PASSWORD`, and `IMESSAGE_OWNER_ADDRESS`. All three are required and unset by default, and the channel shows needs setup until every one is set. A direct connection needs nothing else. If the server is published through Cloudflare Access, for example a Cloudflare Tunnel with an Access policy, also set the service token pair `BLUEBUBBLES_ACCESS_ID` and `BLUEBUBBLES_ACCESS_SECRET`, either both or neither. The Worker accepts HTTP or HTTPS addresses, but plain HTTP sends the server password without transport encryption, so use HTTPS or a tunnel. REST requests do not follow redirects.

To receive iMessage replies and events, set `BLUEBUBBLES_WEBHOOK_SECRET` (unset by default and required for inbound webhooks), point the BlueBubbles webhook at `/v1/in/bluebubbles/<that secret>` on the Hub, and enable a source named `bluebubbles`. `BLUEBUBBLES_IGNORE_CHATS` defaults to empty (see Optional bridge reporting).

`email` sends through the ForwardEmail HTTP API from the Worker and suits digests and low-urgency events. The Worker settings are `FORWARDEMAIL_API_TOKEN`, `EMAIL_FROM`, and `EMAIL_TO`. The sender and recipient addresses live in Worker secrets and stay out of the repository.

`teams` posts an adaptive card to a Microsoft Teams Workflows webhook whose URL is in the Worker secret `TEAMS_WEBHOOK_URL`. The URL must be an https address on `logic.azure.com`, `api.powerplatform.com`, or `webhook.office.com`, with no embedded credentials. Cresset rejects any other address, and the channel then shows needs setup with the reason `bad_url`. The channel stays at needs setup until the owner creates the workflow in their Microsoft 365 tenant and saves the secret. Cresset never creates anything in that tenant.

`toast` shows a Windows or macOS notification through the Cresset agent. Set `{"machine": "<name>"}` to target one computer. An empty name sends to every connected agent that can show a toast. The channel shows needs setup until a compatible agent has registered, and offline when the named machine has no live connection. On Windows, clicking the toast acknowledges the alert when `replies.toast_click` is on, and the Hub retires the same alert on the other channels it went to. A Windows toast that carries a link shows an Open button. macOS shows the notification through Notification Center.

An iMessage for an alert carries the severity and title, a short text, the link, and the source, and leaves out the full report body. The short text is the event's description, or its body when there is no description, cut to 280 characters at the end of a sentence or line where one is close enough. Reply with a question mark to get the alert's details, with up to 700 characters of the description. A Teams card carries the body up to 10,000 characters in total. Email length is unchanged.

`push` sends Web Push to subscribed browsers and to iPhone and iPad Home Screen web apps. On iOS or iPadOS 16.4 and later, add the console to the Home Screen, open it there, and grant notification permission. Push settings control which tiers are sent, quiet hours, and decision notifications.

A route may carry `repeat`, an object `{"every_min": 1-1440, "times": 1-10}`. While the event stays open (not acknowledged, snoozed, or resolved), Cresset sends it again every `every_min` minutes, up to `times` more times, through the same steps. Acknowledging, snoozing, or resolving the event cancels the remaining repeats.

The seeded route `wake-me`, for critical events, sends to iMessage, Telegram, and Web Push at once and repeats every 10 minutes up to 3 times. The other seeded routes are `email-low` (email), `toast-desk` (the existing toast channel, or a new one for the machine named by `TOAST_MACHINE`, or for every connected agent when it is empty), and `teams-self` (Teams, falling back to Telegram).

### Deployment-specific settings

Four optional Worker settings keep deployment choices out of the code. Changing any of them preserves existing saved routing.

- `DISCORD_TARGETS`: comma-separated destination names for the shared Discord channel kind. The default is `admins,admins-chatter,community,general-dev`. The first three entries seed the admin, chatter, and community routes, and a missing chatter or community entry falls back to the first destination. The weekly digest uses the second entry when present and the first otherwise. The console can add destinations and remap one that was retired.
- `DISCORD_RECIPIENT`: the label sent to the adapter in the `recipient` field of private (`discord_dm`) and decision messages. The default is `owner`.
- `TOAST_MACHINE`: the machine name that the seeded `toast-desk` route and its channel send to. The default is empty, which sends to every connected desktop agent.
- `PUSH_TIME_ZONE`: the IANA time zone name, for example `America/Denver`, used for push quiet hours and the daily nudge. The default is `UTC`. Saved push settings stay as they are.

Everything an adapter needs is in [`docs/adapters.md`](docs/adapters.md).

On the free plan, the Worker sends at most 15 queued messages per alarm so one invocation stays under the limit of 50 outbound requests. A longer backlog drains over successive alarms. Each agent's heartbeat updates the stored last-seen time about every 5 minutes, and at that rate Durable Object writes stay well under the free plan's daily limit.

### Optional bridge reporting

The chat bridge logs failed sends and BlueBubbles recovery locally. To also report to Cresset, put `CRESSET_URL` and a send-scope `CRESSET_TOKEN` in the bridge's ignored `.env` file. The bridge posts to `/v1/events` when messages have been stuck for 15 minutes, a message is skipped after repeated rejection, BlueBubbles has been unreachable for 10 minutes, or BlueBubbles recovers after a reported outage. The local logs remain available if the relay cannot accept a post.

Before upgrading a reporting instance, set `CRESSET_HOST` and `CRESSET_COMPONENT` in `.env` to the values on its existing events. For example, earlier versions could use `CRESSET_HOST=charlie` or `CRESSET_HOST=gamemaster`, with `CRESSET_COMPONENT=family-bridge`. New instances default to `bridge` and `chat-bridge`. The host and component preserve matching routing rules, and the component also determines the fingerprint prefix for repeat reports.

If the Worker also receives BlueBubbles webhooks, set the Worker secret `BLUEBUBBLES_IGNORE_CHATS` to a comma-separated list containing the bridged group's GUID. The Worker skips webhook events and replies from those chats, so the same group message does not also become a notification.

## Public files

Cresset can host a small public file for a post to link to, such as a nightly PDF posted to a Discord channel. To upload one, send the raw bytes as the body of `PUT /v1/files/<name>` with a send-scope or agent-scope token. An admin token or no token gets 401, and MCP has no tool for uploads, so this REST call is the only way in. `<name>` is the file name: letters, digits, dot, dash, and underscore, starting with a letter or digit, at most 100 characters, and ending in `.pdf`, `.png`, `.jpg`, `.jpeg`, or `.webp`. A successful upload returns HTTP 201 with `id`, `url`, `bytes`, `content_type`, and `expires_at`, and putting the `url` in an event's `link` field makes the post carry it, which on Discord shows as the link.

Files live in the Hub's own database, so there is no extra storage to set up. Each file can be at most 5 MiB (413 `too_large` above that, 400 `invalid` for an empty body), and a source can hold 60 live files before uploads return 429 `file_limit`. The first bytes must match the type the extension names, so a renamed page or script gets 415 `unsupported_type`. A file expires 30 days after upload and then answers 404, and expired files are deleted the next time any source uploads. The returned `url` looks like `https://<host>/f/<id>/<name>` and is served inline with `nosniff` and a sandbox content security policy, and because the id is 128 random bits nobody can guess the link, but anyone who has it can open the file without signing in, so upload only files meant to be public.

## The desktop agent

On a machine that runs the desktop agent, a local script can send an event by POSTing JSON to `http://127.0.0.1:47311/v1/events` with `Authorization: Bearer <contents of intake.secret in the agent's config directory>`. The agent answers 202 once the event is on disk, then delivers it to Cresset in order and retries until Cresset accepts it, so the script does not have to handle Worker outages. The event takes the fields listed in the Tools section, plus an optional `idempotency_key` that makes a retry a no-op for 24 hours. Local posts always have owner scope. The intake accepts requests only from the same machine, and its port can be changed in the agent's config. The owner can hold delivery with a `hold` file, and the console shows the spool depth.

If the owner configures a handler command in the agent's config, the agent claims `requested` investigations for its machine's source, runs the handler with the event packet on standard input, and reports `fixed`, `needs_human`, or `failed`. Any run that does not report `fixed` leaves the event for a person. The handler command is set only on the machine, and neither Cresset nor an event can change it.

On Windows the agent can forward selected Event Log records, filtered by a provider and level allowlist, and selected app notifications, filtered by an app allowlist. Notification events carry no message text by default and never include mail, chat, banking, or code-like text. Both arrive as events from the owner-only sources `<machine>-eventlog` and `<machine>-notifications`. Both collectors stay off until the owner switches them on, and the Integrations registry lists them at a low tier. The full setup is in `agent/README.md`.

## Examples

Each example shows the MCP tool arguments, the matching command for the `cresset` CLI, or both. The CLI reads `CRESSET_URL` and the token from the environment.

An agent finishing a long job reports it with `cresset_notify`:

```json
{"severity":"info","title":"Nightly index rebuilt","description":"The search index rebuild finished without errors.","project":"search"}
```

```sh
cresset notify "Nightly index rebuilt" "The search index rebuild finished without errors." --severity info --project search
```

An agent that needs a human decision asks with `cresset_ask`, sets an `external_ref` so a retry is safe, and defaults to "wait" if nobody answers within an hour:

```json
{"project":"search","title":"Drop the old index?","options":[{"id":"drop","label":"Drop it"},{"id":"wait","label":"Wait"}],"external_ref":"search-drop-old-index","default_option":"wait","default_at":"2030-01-01T13:00:00Z"}
```

```sh
cresset ask "Drop the old index?" --option "drop=Drop it" --option "wait=Wait" --project search --ref search-drop-old-index --default wait --default-at "$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)"
```

Later, the agent reads the decision with the returned id and checks `state` and `option_id` in the result:

```sh
cresset event <decision-id>
```

A triage agent lists open tier 1 and 2 events, reads one with its investigation packet, queues an investigation, and resolves it with a note:

```sh
cresset events --state open --max-tier 2
cresset event <event-id> --packet
cresset investigate <event-id>
cresset resolve <event-id> "Disk cleared and the job rerun succeeded."
```

An agent tired of a noisy sender previews a rule that sends its low-tier notices to the digest, then proposes the same changes with a rationale:

```sh
cat > changes.json <<'EOF'
[{"op":"upsert_rule","position":0,"rule":{"id":"backup-quiet","name":"Backup notices to digest","match":{"source":"backup-agent","tier_min":4},"route":"digest"}}]
EOF
cresset preview --source backup-agent --tier 4 --changes-file changes.json
cresset propose --label "Backup notices to digest" --rationale "backup-agent posts an info notice after every run; the digest is enough." --changes-file changes.json
```

A plain script with a send-scope token posts to the REST API. REST events require `host`, `component`, `class`, `severity`, `title`, and `description`.

```sh
curl -X POST https://cresset.example.com/v1/events -H "Authorization: Bearer $CRESSET_SCRIPT_TOKEN" -H "Content-Type: application/json" -d '{"host":"box1","component":"backup","class":"failed","severity":"error","title":"Backup failed","description":"Exit code 2."}'
```

## The command line

`cli/cresset.mjs` in the repo is a single Node 22 file with no dependencies, also registered as the `cresset` bin. It calls the same MCP tools, so scopes behave the same as in any MCP client. Set `CRESSET_URL` to the base URL of the instance, for example `https://cresset.example.com`. The CLI reads the token from the environment variable named by `--token-env`, which defaults to `CRESSET_TOKEN`, and never prints it. Output is JSON on stdout.

```sh
cresset notify <title> [description] [--severity N|name] [--host H] [--component C] [--class C] [--kind K] [--scope S] [--project P] [--link URL]
cresset ask <title> --option id=Label --option id=Label [--project P] [--ref REF] [--default ID --default-at ISO]
cresset events [--state S] [--max-tier N] [--limit N]
cresset event <id> [--packet]
cresset ack <id>
cresset snooze <id> [--minutes N]
cresset resolve <id> <resolution>
cresset investigate <id>
cresset status
cresset channels
cresset routes
cresset preview [--event-id ID] [--source S] [--tier N] [--scope S] [--kind K] [--at ISO] [--changes-file FILE]
cresset propose --label L [--rationale R] --changes-file FILE
cresset integrations
cresset diff-report [--since 24h|7d|ISO] [--log FILE]... [--ssh-log host:path]... [--sender NAME]... [--exclude-title TEXT]... [--format text|json]
cresset docs
cresset tools
cresset call <tool> [--json '{...}']
```

For `propose` and `preview`, FILE is a JSON array of edits, and `-` reads it from stdin. `cresset docs` prints this guide, `cresset tools` lists the tools the current token may call, and `cresset call` runs any tool with raw JSON arguments.

The exit code is 0 on success, 1 when the tool returned an error, and 2 for a usage, authentication, or network failure.

`cresset diff-report` checks senders in both mode against what Cresset received. In both mode the client kit appends one line per delivery to `compare.log` in its config folder, recording the old path result, the Cresset result, and whether the Cresset copy was spooled. The command reads that log (default `~/.cresset/compare.log`), plus any extra logs given with `--log` and any remote machine's log given with `--ssh-log host:path`, which it reads through ssh. It then asks Cresset for each sender's events over the window (default `24h`) and matches the two sides.

For each sender the report counts `matched` deliveries, `recovered` ones (spooled and arrived later), `pending` ones (spooled inside the 30 minute grace period), `missing` ones (Cresset acknowledged the delivery but holds no event, or the copy is still spooled after the grace period), `direct_failed` (only Cresset delivered), `lost` (neither path delivered), and `extra` (a Cresset event that no delivery explains). The command exits 0 when the report is clean, 1 when anything is flagged, and 2 on a usage error. A clean report over a long enough window is the evidence for moving a sender to cresset mode.

Each both-mode record in compare.log holds the Cresset event id and a `deduped` flag. The command looks up each id with `cresset_get_event`, and a delivery matches when Cresset holds an event with that id. Cresset merges repeats of the same alert (same fingerprint) into one event with a count, so many records can share one id, and every one of them matches. An id that Cresset does not hold is reported as missing. A record with `direct.configured` set to false has no old path to compare against, so it counts as matched and never as direct_failed. The client kit can post under a Cresset source that differs from the sender name (the claude-hooks sender posts as claude-alpha-hooks), so the command learns each sender's sources from the events its records name. To find `extra` events, it lists the Cresset events for those sources and for the sender name itself, and the sender name catches records that never got an id.

`--sender NAME` limits the report to the named sender and can be repeated. Use it to check one sender before moving it to cresset mode. `--exclude-title TEXT`, also repeatable, skips records and Cresset events whose title contains TEXT, ignoring case. Use it to keep smoke tests out of the counts, for example `--exclude-title "Cresset phase 4 smoke"`. `--since` also takes an ISO time, such as `--since 2026-11-14T21:00:00Z`, to start the window after a known batch of test traffic. Never edit compare.log to remove records. Use these flags to leave them out of the report instead.

## The integrations registry

Cresset keeps a registry of every path that can notify the owner. Each row has an id, name, layer (`shared`, `product`, `harness`, `producer`, or `local`), mode (`direct`, `both`, or `cresset`), the Cresset source name, owner chat, machine, the way the sender delivers today, and a note. The mode is a record the owner keeps. The sender's own client config decides what the sender does.

The console Integrations page lists the rows with each sender's last event time and a count for the past week, both taken from the sender's source, and marks rows in direct mode as bypassing Cresset. An admin bulk-loads rows with `PUT /v1/integrations` and changes one row with `POST /v1/integrations/:id`. Agent and admin tokens can read the registry with `GET /v1/integrations`.

## Automation

Everything Cresset does on its own has a switch on the console Automation page (`/console/automation`), next to a plain line saying what that behavior is doing now. Cresset stores these settings as one JSON object, and the same object is available over the API.

`GET /v1/automation` accepts agent and admin tokens and returns `settings`, `defaults`, and `status`. The `status` block holds the next and last weekly report, the last canary result, and the open watches. `POST /v1/automation` takes an admin token, merges a partial patch such as `{"flap": {"enabled": false}}`, and returns the new settings and status. Two admin endpoints run jobs on demand. `POST /v1/automation/noise` with `{"send": false}` previews this week's noise report, and with `{"send": true}` it sends the report. `POST /v1/automation/canary` with `{"run": true}` runs the canary now.

| Section | Behavior | Fields |
|---|---|---|
| `unacked` | Catch-all reminder for unacknowledged alerts | `enabled`, `max_tier`, `every_min`, `times` |
| `flap` | Repeat collapsing | `enabled`, `threshold`, `window_min`, `summary_min` |
| `deadman` | Dead-man's switch | `enabled`, `agents`, `agent_tier`, `agent_grace_min`, `delivery`, `delivery_failures` |
| `noise` | Weekly noise report | `enabled`, `dow`, `at`, `min_events` |
| `owner_digest` | Evening digest | `enabled`, `at`, `min_tier`, `max_items` |
| `mark_read` | Mark-read sync | `enabled`, `imessage_note` |
| `presence` | Presence-aware routing | `enabled`, `active_s` |
| `canary` | Daily canary | `enabled`, `at`, `off` (channel ids to leave out) |
| `replies` | Short replies | `enabled`, `model`, `toast_click` |

A route can carry an `escalate` list of up to 6 rungs. Each rung has `after_min`, from 1 to 1440 minutes after the previous step went unanswered, and its own delivery steps. Acknowledging an alert on any channel cancels the remaining rungs and reminders. The routing simulator lists the reminders an alert would get, and an event packet shows `next_reminder_at` and the escalation lines.

Repeat collapsing applies when one source, component, and class sends more than `threshold` alerts inside `window_min`. Cresset stores each further alert in full and sends them together as one summary every `summary_min`. A new tier 1 alert always goes out on its own. Nothing is dropped. The summary states how many alerts were held, and held events show a chip in the console inbox.

For the dead-man's switch, the owner can edit a sender's silence watch on the Integrations page. Use a whole number from 1 to 43200 for `expect_every_min`, 0 to 10080 for `grace_min` (default 15), and 1 to 4 for `watch_tier` (default 2). Clear the expected interval in the console or send `null` for `expect_every_min` to turn off the sender's watch. When the sender stays silent past the interval plus grace, Cresset raises an alert from the internal source `cresset`, and it closes that alert itself when the sender reports again. The same switch watches desktop-agent heartbeats and a run of failed deliveries across different events. Cresset's own heartbeat Worker in the edge-relays repo is separate from this feature and is still in place.

The weekly noise report is a digest-kind notice to the owner. It lists how loud each source was, acknowledgment rates, collapsed counts, muted sources, and proposed demotions. A proposed demotion never applies itself. The owner approves it on the Routing page.

The evening digest emails the owner one list of the day's log-only events, the ones routing stored without a notification because their tier was low. It runs once a day at `at` and covers owner-scope events from tier `min_tier` through 5, grouped by source and title with a count for each group and capped at `max_items` lines. Events the owner already acknowledged and events that already notified a channel are left out, and on a day with nothing to list, Cresset sends no email. The digest is a digest-kind notice sent through the `digest-email` route to the owner's email channel, and the Automation page shows the next send time and whether a digest is waiting. Configure it in the `owner_digest` section of the automation settings with `enabled` (default on), `at` (default 18:00), `min_tier` (1 to 5, default 4), and `max_items` (1 to 100, default 40). The weekly noise report is separate and covers source loudness and proposed demotions.

Mark-read sync runs when an alert is acknowledged on one channel. Cresset clears the phone notification and closes the desktop toast. With `imessage_note` on, it also sends one short handled note in iMessage. The channel that received the acknowledgment is not told again.

Presence-aware routing stays off unless a rule sets the option `presence: "toast"` and `presence.enabled` is on. A desktop agent reports idle time. If the owner's last activity was under `active_s` seconds ago, tier 2 to 5 alerts show a desktop toast instead of a phone push. Tier 1 always reaches the phone. If no agent answers within 1.5 seconds, the phone push goes out as usual.

The daily canary runs at `canary.at`. Cresset sends a small test through every channel in use except those listed in `canary.off`, with at most 10 channels per run. A failure raises an alert through the next working channel, and the Automation page shows the last result.

In iMessage and Telegram, a thumbs up, heart, "ok", or "got it" acknowledges the newest open alert in that conversation, and a question mark replies with that alert's details, matched by a fixed table with no model. In iMessage, a tapback (love, like, or question mark) on one alert message, or a typed reply made with the Reply action, acts on that alert alone; Cresset finds it by reading the tapped message from BlueBubbles and matching its headline against the alerts it recently sent over iMessage, and it leaves every alert open when it cannot read or match the message. With `replies.model` on (the default) and a Jev key on the Worker, a typed iMessage message from the owner's own address that the fixed table does not know (plain text, up to 300 characters, no attachment, no tapback) goes to the Jev model, but only when an alert is open for it to answer: the alert it was threaded to, or else the newest open iMessage alert (a reply threaded to a message that is not a recent alert is handled as an ordinary message). Cresset redacts the alert text and the reply before sending them, and it acts only when the model chooses acknowledge or details with a confidence of 0.8 or higher, handling either choice the same way as a fixed-table reply. If the model chooses neither, is unsure, or cannot be reached, Cresset handles the message as an ordinary iMessage message, and Telegram free-form replies are still not read. On Windows, clicking a desktop toast acknowledges that alert when `replies.toast_click` is on (the default), and the Hub retires the same alert on the other channels it went to through mark-read sync.

All of this runs within the free plan's limit of 50 outbound subrequests per invocation. One alarm run spends at most 44 of them, and each automatic check has a fixed cost counted against that budget. When the backlog is longer than one run can cover, the rest finishes on later alarms.

## Sender modes: direct, both, cresset

The Hub owner controls each sender's mode. The client's config supplies a local mode when the Hub has no applicable answer or the client opts out. `direct` runs the old path only. `both` runs the old path and also sends to Cresset, so the two can be compared. `cresset` sends to Cresset first and falls back to the old path, spooling the event for retry, so a Cresset outage loses no message.

The Integrations page lets the owner set the default for new senders, add recent sources to the registry, and set a mode and route for each entry. The Hub starts with a default mode of `cresset`. A sender's route choice saves a source rule in the normal routing configuration. Choosing normal routing removes that rule. More specific rules can still take priority.

Any authenticated client can read `GET /v1/sender-config?sender=NAME`. The Hub checks registry IDs first and source names second. The response gives `sender`, `mode`, `known`, `integration_id`, `default_mode`, and `updated_at`. For an unknown sender, the mode is the Hub default and the integration ID is null. The timestamp is the entry's last save time or, for an unknown sender, the default's last save time. The initial default uses `1970-01-01T00:00:00.000Z`.

Admins and agents can read the registry and recent unregistered sources with `GET /v1/integrations`. An admin can change the default with `POST /v1/integrations-defaults` and register a source with `POST /v1/integrations/register`. Registration lowercases the source and replaces characters invalid in an ID with hyphens. If the resulting ID is `register`, use `POST /v1/integrations/register?edit=1` to edit that entry.

The config names the secret-store key that holds the token, never the token value. The client kit in the next section implements these modes.

## The client kit

### Files

The kit lives in the `clients/` folder of the repo. Each file is a single file with no install step and no dependencies, so you can copy it anywhere.

- `cresset_notify.py`: Python 3.9 or newer, standard library only.
- `cresset-notify.mjs`: Node 22 or newer.
- `cresset-notify.sh`: a POSIX shell wrapper. It runs the Python edition if `python3` or `python` is found beside it, else the Node edition. Set `CRESSET_CLIENT=node` to force Node.

All three take the same arguments, read the same config file, and write the same spool format, so one edition can retry what another edition spooled. On Windows, anything the kit starts runs with no console window. Senders can share one spool folder: a retry posts each queued item with the token of the sender that queued it, because Cresset names an event's source after the token that posts it. If that sender is not in the config, is in direct mode, or has a token that cannot be read, the item stays queued until the sender's own next run.

The Python and Node files can also be imported:

- Python: `send_event(fields, sender_name, fallback=callable)` and `ask_decision(...)`
- Node: `sendEvent(fields, senderName, { fallback })` and `askDecision(...)`

A `fallback` callable is the sender's existing delivery path and takes precedence over a fallback command in the config. If the config file is absent, the library calls the supplied fallback directly. For a command-line sender that only runs a local command, use a config with a `fallback` argument list under its sender entry and leave `url` and `token_key` unset. The command can deliver by email, a webhook, or a local log.

### Config file

The kit reads `~/.cresset/cresset.json`, or the path in the `CRESSET_CONFIG` environment variable. `CRESSET_HOME` moves the whole `~/.cresset` folder.

Top-level keys:

- `url`: the base URL of the instance.
- `token_key`: the name of the secret-store key that holds a send-scope or agent-scope token. This is never a token value. If an environment variable with that name is set, the kit uses its value. Otherwise it runs `secret_command`.
- `secret_command`: an argument list run without a shell, where `{key}` is replaced by the key name, for example `["my-secret-cli", "get", "{key}"]`. The command must print the token on standard output and nothing else.
- `timeout_seconds`: the limit for each request to Cresset. Default 4.
- `secret_timeout_seconds`: the limit for `secret_command`. Default 20.
- `fallback_timeout_seconds`: the limit for the old path. Default 60.
- `spool_dir`: default `spool` beside the config file.
- `compare_log`: default `compare.log` beside the config file.
- `default_mode`: the local mode when the sender has no mode set. The kit defaults to `cresset` when both `url` and `token_key` are configured and to `direct` otherwise.
- `remote_config`: set to `false` to opt out of Hub mode lookup. The default is enabled. Set `CRESSET_REMOTE_CONFIG=0` to opt out for a run.
- `remote_ttl_seconds`: how long the client reuses a sender's cached mode or waits to retry a failed lookup. Default 600.
- `remote_timeout_seconds`: the time limit for a mode lookup, including reading the token. Default 1.5.
- `senders`: an object keyed by sender name.

A sender is whatever names itself with `--sender`, such as a script, a hook, or an agent. Each sender entry can set `mode` and override top-level settings. A sender can set `remote_config` to `false` to pin its local mode. To disable lookups for all senders, set `remote_config` to `false` at the top level. A sender entry also takes these keys:

- `fallback`: the old path, described under Modes in detail.
- `defaults`: default event fields for this sender, for example `{"component":"backup","class":"failed","severity":2}`.
- `stop_notice`: for Claude Code hooks, described under Wiring each location.

Before sending, asking, or draining, the client looks up the sender's mode at `GET /v1/sender-config?sender=NAME` with the sender's bearer token. The Hub mode applies to a registered sender. For a sender the Hub does not know, its default applies if there is no local sender entry. An explicit local entry keeps its local mode in that case.

The client stores each valid answer's mode, registration flag, and fetch time in `remote-config.json` beside the config file. If the Hub is unavailable or the lookup fails, the client uses the last valid answer if available, then falls back to the local mode.

Example config:

```json
{
  "url": "https://cresset.example.com",
  "token_key": "CRESSET_MYTOOL_TOKEN",
  "secret_command": ["my-secret-cli", "get", "{key}"],
  "timeout_seconds": 4,
  "default_mode": "direct",
  "senders": {
    "backup-script": {
      "mode": "both",
      "fallback": ["/path/to/old-alert.sh", "{severity_name}", "{title}", "{description}"],
      "defaults": {"component": "backup", "class": "failed", "severity": 2}
    },
    "claude-hooks": {
      "mode": "both"
    }
  }
}
```

### Sending and asking

Each command prints a single line of JSON.

```
cresset-notify.sh send --sender NAME --title T [--attach FILE] [--description D] [--severity N|name] [--tier N] [--host H] [--component C] [--class K] [--kind K] [--scope S] [--category C] [--project P] [--repo R] [--next-step S] [--link URL] [--fingerprint F] [--recovers F] [--recovers-class K] [--thread-key K] [--body B]
cresset-notify.sh ask --sender NAME --title T --option id=Label --option id=Label [--description D] [--project P] [--ref REF] [--default ID --default-at ISO]
cresset-notify.sh drain --sender NAME
cresset-notify.sh status --sender NAME [--refresh]
```

`drain` retries the spool immediately in `both` or `cresset` mode. `status` reports `local_mode`, `effective_mode`, and `remote`, whose values are `off`, `cached`, `fetched`, `failed`, and `none`. `failed` covers lookup failures, including when a stale answer is used. `none` means there is no URL or token source configured. `status --refresh` tries the Hub immediately when lookups are enabled. Status also reports the URL, token key name, token length, pending and rejected counts, and whether a fallback is set.

When you omit a field, the kit fills it in. `host` becomes the machine name, `component` becomes the sender name, `class` becomes `notice`, severity becomes 4 (info), and the description repeats the title. Severity accepts a number from 1 to 5 or one of the names `critical`, `error`, `warning`, `info`, and `transactional`, and `--tier` works as an alias for it.

Before sending, the kit strips control characters and clips the title to 120 characters, the description to 1000, and the body to 8000. Cresset therefore does not refuse an event for its length.

For a decision, `--ref` sets the `external_ref`. The kit generates one when you leave it out, but a value of your own keeps a retry from asking the owner twice.

`send --attach FILE` uploads a PDF, PNG, JPEG, or WebP of at most 5 MiB, then posts the event with the returned link as `link`; an explicit `--link` takes precedence, and the file is still uploaded. On success the result gains `attach` with `ok`, `url`, and `bytes`. If the file cannot be read or the upload fails, the kit sends nothing and spools nothing, prints a JSON line with `delivered` false, `attach.ok` false, and the reason, and exits 1, so a retry never posts the event twice. The upload times out after 60 seconds by default (set `upload_timeout_seconds` in the config to change it), and in `direct` mode the kit does not contact Cresset, so it skips the upload.

The kit posts to the REST API at `/v1/events` and `/v1/decisions`, so a token with send scope is enough.

These examples use a POSIX shell (Git Bash on Windows):

```sh
/path/to/cresset-notify.sh send --sender backup-script --title "Backup failed" --description "The target disk is full." --severity error --fingerprint backup-failed
/path/to/cresset-notify.sh ask --sender deploy-script --title "Deploy v1.4.0 to production?" --option go=Deploy --option hold=Wait --ref deploy-v1.4.0 --default hold --default-at 2030-01-01T18:00:00Z
/path/to/cresset-notify.sh status --sender backup-script
python3 /path/to/cresset_notify.py drain --sender backup-script
```

### Modes in detail

A sender's `fallback` is its old path: an argument list run without a shell. In each argument the kit replaces `{title}`, `{description}`, `{severity}`, `{severity_name}`, `{host}`, `{component}`, `{class}`, and any other event field. The command also gets the full event as JSON on standard input and in the `CRESSET_EVENT_JSON` environment variable. A leading `~/` in an argument is expanded. The old path counts as delivered when it exits 0.

- `direct`: runs the old path only and spools nothing.
- `both`: runs the old path, then sends to Cresset. A Cresset failure is spooled. The old path already delivered the event, so the spool only completes Cresset's record. Every event appends one JSON line to the compare log with the time, sender, key, title, effective `mode`, and `mode_source` (`remote` or `local`), plus whether each path worked and how many milliseconds it took. For Cresset the line also records the HTTP status, the event id, `deduped`, and `delivered`. Read this file to compare the two paths before you switch a sender to `cresset`.
- `cresset`: retries any spooled items first, then sends to Cresset. If Cresset fails (no connection, a timeout, a 5xx answer, 429, 401, 403, or a token that could not be read), the kit runs the old path and spools the event, so nothing is lost. When the spool drains later, the event reaches Cresset, so a late copy can arrive for an event the old path already delivered. The spooled file records `fallback_delivered`.

The delivery result also reports `delivered` (at least one path worked) and `spooled`.

### The spool

The spool is a folder with one JSON file per pending item. File names sort in arrival order. Every run in `cresset` or `both` mode retries the spool first, oldest item first, and stops at the first failure to keep the order. An item leaves the spool only after Cresset accepts it.

An event's key is its `fingerprint` if the caller gave one, else a hash of host, component, class, title, and description. A decision's key is its `external_ref`. When an item with the same key arrives while one is waiting, it folds into the waiting item and adds to its `count`.

A lock file stops two runs from draining at once. A lock file more than two minutes old is treated as stale.

If Cresset refuses the payload itself with HTTP 400, 404, 409, 413, or 422, a retry cannot help. The kit moves the item to a `rejected` folder with a `.why` file, and the old path still runs. The kit deletes nothing except items Cresset accepted.

### The token

The kit reads the token at send time and never caches it. The token never goes into the spool, the compare log, any output, or any error message. A token that cannot be read counts as Cresset being unreachable.

### Exit codes

- `0`: at least one path delivered.
- `1`: nothing delivered, and the event is spooled for retry.
- `2`: usage or config error.

## Wiring each location

### Claude Code

Add a `Notification` hook to the Claude Code `settings.json`. Merge it into the existing hooks instead of replacing them.

```json
{"hooks":{"Notification":[{"hooks":[{"type":"command","command":"node /path/to/cresset-notify.mjs send --sender claude-hooks --from-hook claude","timeout":15}]}]}}
```

In the Cresset config, add a sender named `claude-hooks` under `senders`:

```json
"claude-hooks": {"mode": "both"}
```

`--from-hook claude` reads the hook's JSON from standard input. Each Notification becomes an event with component `claude-code`, class `needs-input`, category `workitem`, tier 3 (tier 4 for the idle prompt), the title "Claude needs your input", and the hook's message as the description.

Claude Code has no old path for these notices, so this sender has no `fallback`, and a Cresset failure is only spooled.

`Stop` notices are off by default because they are noisy. The kit ignores `Stop` hook input unless the sender sets `"stop_notice": true`. To use it, add the same command under `Stop` and set that key.

### Codex

Both pieces go in `~/.codex/config.toml`. The MCP server entry is shown in the Connect section. The `notify` setting runs a command after each finished turn and appends one JSON argument:

```toml
notify = ["node", "/path/to/cresset-notify.mjs", "send", "--sender", "codex-notify", "--from-hook", "codex"]
```

`--from-hook codex` reads that JSON argument and makes an event with component `codex`, class `turn-ended`, tier 4, and the first 300 characters of the last assistant message as the description. Without a `codex-notify` entry under `senders`, this sender uses `default_mode`.

Codex allows exactly one `notify` command. If the file already has one, write a small script that runs the existing command with the same arguments and then runs the client, and point `notify` at that script.

### Hermes

A Hermes home keeps skills as folders under its `skills` directory, each with a `SKILL.md`. Copy the generated `cresset` skill folder there, and add an MCP server entry named `cresset` as shown in the Connect section.

Hermes alert scripts and watchdogs call the shell wrapper and set their old direct code as the sender's `fallback`:

```sh
/path/to/cresset-notify.sh send --sender NAME ...
```

Give each script its own sender name so the compare log and the console tell them apart.

### Scripts and other tools

A shell script calls the wrapper:

```sh
/path/to/cresset-notify.sh send --sender my-script --title "Backup failed" --severity error --component backup --class failed --fingerprint backup-failed
```

A Python or Node program imports the kit file and passes its existing sender as `fallback`. A tool that runs a command, such as a cron job, uses the shell wrapper. A tool that can only call a URL uses the REST example in Examples and has no spool.

## Limits and guarantees

- Owner-scope events never reach a shared channel, meaning a channel whose kind others can read, such as Discord. No routing rule can change that.
- Tier 1 events are never muted.
- Every accepted event is stored. Routing chooses where to notify, a rule such as "log only" still stores the event, and nothing in routing deletes an event.
- Each token has a daily budget, by default 500 accepted posts per day. A post over budget returns HTTP 429 `budget`.
- Request bodies are limited to 64 KiB, except file uploads to `PUT /v1/files/<name>`, which accept up to 5 MiB.
- Obvious secrets in event text are masked before storage, and `redacted` in the response says when that happened. Do not send credentials.
- Free Cloudflare plan limits apply, and the Worker keeps the work per call small.
- Every routing save is versioned, with the last 50 kept, and can be undone in the console.
- In both mode, after resolving the mode, the kit runs the old path first and spools the Cresset copy for retry if Cresset is unavailable.
