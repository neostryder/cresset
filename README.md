# Cresset

A self-hosted notification and decision hub that runs on your own Cloudflare account.

Cresset takes alerts and questions from your programs, scripts, and AI agents and gets them to you on your phone, in a chat app, by email, or as a desktop popup. Rules you set in one web console decide where each message goes and how loud it is. When a program asks you a question, Cresset collects your answer so the program can read it later.

## How it works

```mermaid
flowchart LR
    S["Programs, scripts, and AI agents"] -->|"alert or question"| H["Cresset Hub"]
    H --> R{"Your routing rules"}
    R --> C1["Phone: Telegram, Web Push, iMessage"]
    R --> C2["Chat: Teams, Discord"]
    R --> C3["Email"]
    R --> C4["Desktop popup"]
    C1 --> Y["You"]
    C2 --> Y
    C3 --> Y
    C4 --> Y
    Y -->|"your answer"| H
    H -->|"answer read later"| S
```

Cresset handles two kinds of message:

- An **event** is an alert with a tier from 1 to 5: 1 critical, 2 error, 3 warning, 4 info, and 5 transactional. The tier decides how loud the delivery is. A critical event can wake you: the built-in route `wake-me` sends to iMessage, Telegram, and Web Push at once, then repeats every 10 minutes, up to 3 more times, until you acknowledge it.
- A **decision** is a question with two to eight options. You answer in Telegram, the console, a push notification, iMessage, or Discord (through an adapter), and the tool that asked reads the answer later. Decisions never go to shared channels.

Cresset runs as one Cloudflare Worker with one Durable Object, called the Hub, which stores everything in SQLite. Ordinary personal use stays within Cloudflare's free plan. The Hub sends at most 15 queued messages per alarm to stay under the free plan's request limit.

## Where it can reach you

| Channel | What you need | Notes |
| --- | --- | --- |
| Telegram | A Telegram bot token, webhook secret, and chat ID | Required by the Worker today. |
| Web Push | A `mailto:` address for `VAPID_SUBJECT` | Browser and phone notifications. |
| iMessage | A BlueBubbles server you run on a Mac | Used by the `wake-me` route. |
| Email | A ForwardEmail account | Sent through the ForwardEmail HTTP API. |
| Desktop toasts | The Cresset desktop agent in `agent/` | Windows, macOS, and Linux. |
| Microsoft Teams | A Teams Workflows webhook | |
| Discord, or any other chat service | A signed adapter that you supply | See [docs/adapters.md](docs/adapters.md) and [examples/adapter/](examples/adapter/). |

Each channel shows a health status in the console (ok, failing, needs setup, or untested) and has a **Test** button.

## Quick start

> [!IMPORTANT]
> The console and admin routes sit behind Cloudflare Access, and you sign in with your identity provider. Set up a Cloudflare Access application for your hostname before you deploy.

1. Get the requirements ready: Node 22 or later, pnpm, a Cloudflare account with Workers and Durable Objects enabled, a domain on Cloudflare for the Worker's hostname, and a Cloudflare Access application protecting that hostname.
2. Install dependencies:

   ```sh
   pnpm install
   ```

3. Copy `wrangler.jsonc` to `wrangler.local.jsonc` (Git ignores it) and set these values:

   | Setting | Example |
   | --- | --- |
   | `routes[0].pattern` | `cresset.example.com` |
   | `CF_ACCESS_TEAM_DOMAIN` | `example.cloudflareaccess.com` |
   | `CF_ACCESS_AUD` | The Access application audience tag, 64 hexadecimal characters |
   | `PUBLIC_ORIGIN` | `https://cresset.example.com` |
   | `VAPID_SUBJECT` | A `mailto:` address for web push |

4. Set the required Worker secrets, one at a time:

   ```sh
   pnpm exec wrangler secret put ADMIN_TOKEN
   pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN
   pnpm exec wrangler secret put TELEGRAM_WEBHOOK_SECRET
   pnpm exec wrangler secret put TELEGRAM_CHAT_ID
   ```

5. Deploy:

   ```sh
   pnpm deploy
   ```

   The deploy stops with a clear message if `wrangler.local.jsonc` still has the example values.

6. Open the console at your hostname, sign in through Cloudflare Access, mint a source token, and send a test event:

   ```sh
   cresset notify "Hello" "First test event"
   ```

> [!NOTE]
> Settings for every other channel are optional and listed in [INTEGRATION.md](INTEGRATION.md): BlueBubbles for iMessage, ForwardEmail for email, a Teams webhook, a Discord adapter URL and secret, and `TYPESAFE_API_KEY` for understanding free-text replies.

## Send your first alert

The `cresset` command is a single dependency-free Node file at `cli/cresset.mjs`. It reads the Cresset address and token from environment variables or a config file.

```sh
cresset notify "Backup finished" "Nightly backup took 4 minutes" --severity info
cresset ask "Deploy now?" --option yes=Deploy --option no=Wait
cresset events
cresset ack <id>
cresset status
```

Programs can also send an alert with `POST /v1/events`. AI agents and other MCP clients, such as Claude Code, Codex, and Hermes, can connect to `https://cresset.example.com/mcp` with a bearer token and use tools such as `cresset_notify` and `cresset_ask`.

> [!TIP]
> If you already have scripts that send notifications another way, the client kit in `clients/` can send to both paths at once so you can compare them before switching over.

## What is in this repository

| Path | Contents |
| --- | --- |
| `src/` | The Cloudflare Worker and the Hub. |
| `cli/` | The `cresset` command line tool. |
| `clients/` | Drop-in senders for Node, Python, and shell. |
| `agent/` | The Cresset desktop agent for desktop toasts and local intake. |
| `bridge/` | An optional chat bridge between one Discord text channel and one iMessage group chat. |
| `examples/adapter/` | A runnable reference adapter. |
| `docs/` | Guides, including [docs/adapters.md](docs/adapters.md). |
| `teaching/` | Generated teaching files for AI agents. |
| `scripts/` | Repository scripts. |
| `tests/` | The test suite. |
| `INTEGRATION.md` | The complete reference guide. |

<details>
<summary><strong>How routing rules work</strong></summary>

Rules match on source, host, component, class, project, kind, scope, category, tier range, and whether the event has a body. When more than one rule matches, the most specific rule wins.

A rule points to a route. A route is an ordered list of delivery steps, with a fallback list and an optional repeat.

You edit rules in the console. Every save is versioned and can be undone. An AI agent can only propose rule changes. You approve or reject each proposal in the console, and nothing applies without your approval.

</details>

<details>
<summary><strong>Token scopes</strong></summary>

| Scope | Allows |
| --- | --- |
| `send` | Post events and questions only. |
| `agent` | Everything in `send`, plus read, acknowledge, snooze, resolve, request investigations, and preview and propose routing. |
| admin | The owner's token, used for the console and for minting sources with `POST /v1/sources`. |

Tokens are shown once and stored hashed.

</details>

<details>
<summary><strong>Ways to talk to Cresset</strong></summary>

**MCP.** An HTTP endpoint at `https://cresset.example.com/mcp` (Streamable HTTP, stateless, bearer token). Tools include `cresset_notify`, `cresset_ask`, `cresset_status`, and `cresset_docs`, plus read and act tools for the `agent` scope.

**REST.** `POST /v1/events` sends an alert. `POST /v1/sources` mints a token and needs the admin token. `GET /v1/sender-config` returns per-sender modes.

**Client kit.** `clients/` has small drop-in senders: `cresset-notify.mjs` (Node), `cresset_notify.py` (Python), and `cresset-notify.sh` (shell). Each runs in one of three modes:

| Mode | Behavior |
| --- | --- |
| `direct` | Uses only the sender's old path. |
| `both` | Sends through the old path and Cresset, to compare. |
| `cresset` | Sends to Cresset first, and falls back to the old path if Cresset is unreachable. |

Failed sends are spooled to disk and retried.

**Public files.** A tool can upload a small file with `PUT /v1/files/<name>` and link to it. Files can be up to 5 MiB and are kept for 30 days.

</details>

<details>
<summary><strong>Desktop agent</strong></summary>

The agent in `agent/` is a dependency-free Node program (Node 22 or later) for Windows, macOS, and Linux. It holds a WebSocket to the Hub, shows desktop toasts, and sends a heartbeat. It also runs a loopback-only intake on `127.0.0.1:47311` that local scripts can POST events to. Those events are spooled to disk and retried while the Hub is unreachable. The agent can forward selected Windows Event Log records and app notifications.

Installers: `install.ps1` (Windows), `install-macos.sh` (macOS), and `install-linux.sh` (Linux).

</details>

<details>
<summary><strong>Optional channel setup</strong></summary>

Only the Telegram secrets are required. [INTEGRATION.md](INTEGRATION.md) lists the settings for each optional channel:

- iMessage: your BlueBubbles server settings.
- Email: your ForwardEmail settings.
- Microsoft Teams: a Workflows webhook.
- Discord: your adapter URL and secret.
- Free-text replies: `TYPESAFE_API_KEY`.

Set each one as a Worker secret with `pnpm exec wrangler secret put NAME`, then use the channel's **Test** button in the console.

</details>

<details>
<summary><strong>Privacy and data</strong></summary>

Everything lives in your own Cloudflare account. There is no hosted service and no telemetry.

Every channel has either an owner audience or a shared audience. If you mark a source as owner-only, its events never reach a shared channel such as a Discord channel, whatever the sender requests. Decisions never go to shared channels.

Credentials live in Wrangler secrets or in an ignored `.dev.vars` or `.env` file, never in the repository. The API never prints secrets back. The repository's checks fail if `wrangler.local.jsonc` or anything in `bridge/data/` is tracked.

</details>

<details>
<summary><strong>Local development and checks</strong></summary>

```sh
pnpm dev
pnpm typecheck
pnpm test
pnpm docs:check
pnpm teaching:check
```

</details>

## Bring your own adapter

Discord, and any other place Cresset does not reach directly, connects through a signed adapter that you run. The adapter receives the Hub's signed messages and reports decision answers back. [docs/adapters.md](docs/adapters.md) describes the protocol, and [examples/adapter/](examples/adapter/) is a runnable reference adapter in dependency-free Node that listens on `127.0.0.1`.

## Learn more

- [INTEGRATION.md](INTEGRATION.md): the complete reference for token scopes, tools, routing, channels, the client kit, and limits. The same guide is available inside the console and as an MCP resource.
- [bridge/README.md](bridge/README.md): the optional bridge that joins one Discord text channel to one iMessage group chat in both directions through BlueBubbles. It runs as a Node 26 service in Docker, and reporting to Cresset from the bridge is optional.
- [agent/README.md](agent/README.md): the desktop agent.

## Contributing

Open an issue or a pull request. Run `pnpm typecheck` and `pnpm test` before you submit.

## License

Apache-2.0. See [LICENSE](LICENSE).
