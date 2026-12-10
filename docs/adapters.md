# Adapters

An adapter is a small HTTPS service that receives messages from the Cresset Hub and delivers them somewhere Cresset does not reach by itself. The Hub is the Cresset Worker, the Cloudflare Worker that routes events to channels. When the Hub has something to deliver, it sends a signed JSON message to the adapter's URL. The adapter checks the signature and then posts the message to Discord, Slack, Matrix, SMS, a pager, a log file, or any other destination it chooses.

The repository includes a dependency-free reference adapter in `examples/adapter/server.mjs`. It logs every message and can forward each one to an incoming webhook. You can run it as it is or use it as the starting point for your own adapter.

## When you need one

Cresset has built-in channels for Telegram, Web Push, iMessage through BlueBubbles, email, Microsoft Teams, and desktop toasts. You do not need an adapter for any of these.

Every other destination uses a single extension point, the signed HTTPS adapter. Write one when you want Cresset to deliver to a chat app, webhook, or service that has no built-in channel.

The protocol defines two channel kinds, and the adapter decides what each one means:

| Channel kind | Meaning |
| --- | --- |
| `discord` | A shared channel. Each message names one or more destinations, which the adapter maps to its own rooms or channels. |
| `discord_dm` | An owner-only private message. Each message names a recipient label, which the adapter maps to a specific person or account on its service. |

## How messages flow

```mermaid
sequenceDiagram
    participant Hub as Cresset Hub
    participant Adapter
    participant Chat as Chat service
    Hub->>Adapter: POST signed "post" message
    Adapter->>Chat: Deliver to mapped destination
    Adapter-->>Hub: 2xx (delivered)
    Hub->>Adapter: POST signed "decision" message
    Adapter->>Chat: Show question and options
    Adapter-->>Hub: 2xx (delivered)
    Chat->>Adapter: Person picks an option
    Adapter->>Hub: POST signed answer to /v1/in/discord
    Hub-->>Adapter: 200 {"ok": true, ...}
```

## Try the reference adapter

The reference adapter is a single Node ES module with no dependencies. It needs Node 22 or later.

1. Choose a shared secret. The Hub and the adapter both use it to sign and verify messages.
2. Copy `examples/adapter/config.example.json` and edit it. The file holds `host` (default `127.0.0.1`), `port` (default `8788`), and `hub_url`, the base URL of your Hub, for example `https://hub.example.com`.
3. Start the adapter. It reads the secret from the environment:

   ```sh
   DISCORD_ADAPTER_SECRET=<secret> node examples/adapter/server.mjs examples/adapter/config.example.json
   ```

4. Optionally, forward messages to an incoming webhook. If `ADAPTER_WEBHOOK_URL` is set, the adapter also sends a plain-text rendering of each message to that URL as JSON `{"text": "..."}`. Many incoming-webhook services accept this format.

   ```sh
   ADAPTER_WEBHOOK_URL=https://hooks.example.com/incoming/abc123 DISCORD_ADAPTER_SECRET=<secret> node examples/adapter/server.mjs examples/adapter/config.example.json
   ```

5. To answer a decision from the command line, pass `answer`, the decision id, and an option id. The command prints `{"ok":true}` on success:

   ```sh
   DISCORD_ADAPTER_SECRET=<secret> node examples/adapter/server.mjs <config file> answer <decision id> <option id>
   ```

The adapter accepts `POST /` only. It verifies the signature and timestamp, handles the four actions, writes one JSON log line per message (with `action`, `event_id`, `decision_id`, and `title`) to standard output, and replies `204`. It rejects a message with the following status codes:

| Status | Reason | Cause |
| --- | --- | --- |
| 401 | `bad_signature` | The signature does not match. |
| 401 | `stale_timestamp` | The timestamp is more than 300 seconds from the adapter's clock. |
| 409 | `replay` | The adapter has already seen this signature. |
| 413 | | The body is larger than 64 KiB. |
| 400 | | The body is not valid JSON, or the action is unsupported. |
| 502 | `webhook_failed` | Forwarding to `ADAPTER_WEBHOOK_URL` failed, so the Hub retries the message. |

> [!NOTE]
> The replay cache is kept in memory for each process, and each signature stays in it for five minutes. Restarting the process clears the cache.

## Connect it to your Hub

The Hub runs on Cloudflare's network, so it must reach the adapter over the public internet. The reference adapter binds to `127.0.0.1`, which the Worker cannot reach. Put a Cloudflare Tunnel or an HTTPS reverse proxy in front of it, so that it answers at a public address such as `https://adapter.example.com`.

> [!IMPORTANT]
> The Hub does not follow redirects. Set `DISCORD_ADAPTER_URL` to the exact URL that accepts the POST.

1. Set `DISCORD_ADAPTER_URL` and `DISCORD_ADAPTER_SECRET` on the Worker. To store the secret:

   ```sh
   pnpm exec wrangler secret put DISCORD_ADAPTER_SECRET
   ```

2. Open the console's Channels page and add a Discord channel or a private channel.
3. Press Test. The reference adapter logs the test message.

The Hub treats the adapter as configured only when both `DISCORD_ADAPTER_URL` and `DISCORD_ADAPTER_SECRET` are set. You can set each of these Worker settings as a secret or as a var:

| Setting | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DISCORD_ADAPTER_URL` | Yes | | The adapter's public HTTPS URL. |
| `DISCORD_ADAPTER_SECRET` | Yes | | The shared secret used to sign messages in both directions. |
| `DISCORD_TARGETS` | No | `admins,admins-chatter,community,general-dev` | Comma-separated destination names for the shared `discord` channel kind. |
| `DISCORD_RECIPIENT` | No | `owner` | The label for the owner-only `discord_dm` channel kind. |

The first three entries in `DISCORD_TARGETS` seed the admin, chatter, and community routes. If the list has no chatter or community entry, those routes use the first destination. The weekly digest uses the second entry when there is one and the first otherwise. In the console you can add destinations and remap a retired one. The adapter receives the chosen names in the `destinations` field of each `post` message.

`DISCORD_RECIPIENT` arrives in the `recipient` field of `dm`, `decision`, and `decision_update` messages.

## Write your own

An adapter can be written in any language that can serve HTTPS and compute HMAC-SHA256. HMAC-SHA256 is a keyed hash: both sides hash the same input with the shared secret, so a matching result proves that the sender holds the secret. Follow these rules:

- Verify the signature before you parse or act on the body. Compute the HMAC over the raw bytes as they arrived, compare the result in constant time, reject a timestamp more than 300 seconds from your clock, and refuse a signature you have already seen.
- Be idempotent. The Hub retries failed messages, so the same message can arrive more than once. Use `event_id` (when it is not null) and `decision_id` to recognize a repeat, and deliver each message only once.
- Answer quickly. The Hub waits up to 8 seconds for a response. Return a 2xx status once the message is delivered. If delivery failed and the Hub should try again, return a 5xx status.
- Check who answers a decision. The Hub trusts any correctly signed callback, so the adapter must make sure that the person answering is allowed to.

> [!WARNING]
> Field lists in this page are a summary. The exact JSON Schema for every action is generated from the Hub's code into [`docs/adapter-contract.json`](adapter-contract.json), and `pnpm contract:check` fails if that file drifts from the code. Build against that file and do not copy field lists by hand.

To test a change to the reference adapter, run `pnpm test`. The tests in `tests/` cover the example's signature check and answer signing.

## Protocol reference

<details>
<summary>Signing</summary>

Every message from the Hub is an HTTP `POST` with content type `application/json` and two headers:

| Header | Value |
| --- | --- |
| `x-cresset-timestamp` | Unix time in seconds, 9 to 12 digits. |
| `x-cresset-signature` | `sha256=` followed by the lowercase hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the shared secret. |

To verify a message:

1. Read the raw body bytes before any JSON parsing.
2. Build the string `<timestamp>.<raw body>` and compute its HMAC-SHA256 with the shared secret.
3. Compare `sha256=<hex>` with the header in constant time.
4. Reject the message if the timestamp is more than 300 seconds from your clock.
5. Reject the message if you have seen the signature recently. The reference adapter keeps signatures for five minutes.

Answer callbacks from the adapter to the Hub use the same headers and the same method.

</details>

<details>
<summary>Action: <code>post</code></summary>

A message for the shared `discord` channel kind.

| Field | Description |
| --- | --- |
| `action` | `"post"` |
| `event_id` | String or null. |
| `kind` | One of `alert`, `triage`, `moderation`, `digest`, `status`, or `notice`. |
| `scope` | One of `owner`, `admins`, or `community`. |
| `severity` | The event's severity. |
| `tier` | 1 to 5. |
| `project` | String or null. |
| `repo` | String or null. |
| `title` | Message title. |
| `body` | Message body. |
| `link` | String or null. |
| `thread_key` | String or null. |
| `tags` | Array. |
| `destinations` | Array of destination names from `DISCORD_TARGETS` or the console. |

</details>

<details>
<summary>Action: <code>dm</code></summary>

A private message for the owner-only `discord_dm` channel kind.

| Field | Description |
| --- | --- |
| `action` | `"dm"` |
| `event_id` | String or null. |
| `recipient` | The `DISCORD_RECIPIENT` label. |
| `source` | The message's source. |
| `level` | One of `error`, `warn`, or `info`. |
| `buzz` | True when the tier is 2 or lower, meaning the adapter should request a sound. |
| `tier` | 1 to 5. |
| `severity` | The event's severity. |
| `project` | String or null. |
| `title` | Message title. |
| `body` | Message body. |
| `link` | String or null. |

</details>

<details>
<summary>Action: <code>decision</code></summary>

A question for the owner. The adapter shows the options and reports the answer through the answer callback.

| Field | Description |
| --- | --- |
| `action` | `"decision"` |
| `decision_id` | UUID of the decision. Send it back in the answer callback. |
| `recipient` | The `DISCORD_RECIPIENT` label. |
| `source` | The decision's source. |
| `project` | The project the decision belongs to. |
| `title` | Question title. |
| `description` | String or null. |
| `source_url` | String or null. |
| `options` | Array of objects, each with an `id` and a `label`. |
| `allow_text` | Boolean. True when a free-text answer is accepted. |
| `urgent` | Boolean. |
| `expires_at` | ISO time string. |

</details>

<details>
<summary>Action: <code>decision_update</code></summary>

Sent after a decision has been answered somewhere else, so the adapter can update or close its own copy of the question.

| Field | Description |
| --- | --- |
| `action` | `"decision_update"` |
| `decision_id` | UUID of the decision. |
| `recipient` | The `DISCORD_RECIPIENT` label. |
| `title` | Question title. |
| `state` | The decision's new state. |
| `option_id` | String or null. |
| `option_label` | String or null. |
| `answer_text` | String or null. |
| `answered_by` | String or null. |

</details>

<details>
<summary>Responses</summary>

Any 2xx status means the message was delivered. Any other status means it was refused or failed, and the Hub retries failed messages from its outbox.

A non-2xx response may include a JSON body with a `reason` of 1 to 40 lowercase letters and underscores, which the Hub shows in its delivery log:

```json
{"reason": "dm_closed"}
```

The Hub waits up to 8 seconds for a response.

</details>

<details>
<summary>Answer callback</summary>

To report an answer to a decision, `POST` to `<your Hub URL>/v1/in/discord`, for example `https://hub.example.com/v1/in/discord`. Sign the request with the same headers, the same method, and the same secret as Hub messages. The path name is historical, and the endpoint serves any adapter.

The body is JSON with `decision_id` and exactly one way of answering:

| Field | Description |
| --- | --- |
| `decision_id` | Required. The UUID from the `decision` message. |
| `option_id` | One of the decision's option ids. |
| `emoji` | An emoji, matched against the options. |
| `text` | A free-text answer. Accepted only when `allow_text` was true. |
| `dismiss` | `true` to dismiss the decision. |
| `user_id` | Optional. Up to 32 characters. |

Unknown fields are rejected.

```json
{"decision_id": "123e4567-e89b-12d3-a456-426614174000", "option_id": "approve", "user_id": "user-1"}
```

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{"ok": true, "state": ..., "option_id": ..., "option_label": ...}` | The answer settled the decision. |
| 200 | `{"ok": false, "error": "already_decided", ...}` | Someone answered first. |
| 200 | `{"ok": false, "error": "no_match"}` or `emoji_not_an_option` | The answer matched no option. |
| 404 | `not_found` | The decision id is unknown. |
| 401 | | The signature is bad or the timestamp is stale. |

</details>

## Why the settings say Discord

Discord was the first adapter, so the Worker settings are named `DISCORD_ADAPTER_URL`, `DISCORD_ADAPTER_SECRET`, `DISCORD_TARGETS`, and `DISCORD_RECIPIENT`. The channel kinds `discord` and `discord_dm` and the callback path `/v1/in/discord` carry the same name. None of the protocol is specific to Discord, and these settings apply to any adapter.
