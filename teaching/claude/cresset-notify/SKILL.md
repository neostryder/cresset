---
name: cresset-notify
description: "Use when a task should send the owner a notice or ask the owner for a decision through Cresset, or when a script or tool needs wiring to Cresset with the client kit."
---

# cresset-notify

This skill lets you send the owner a notice or ask for a decision through Cresset, and it explains how to wire a script to the client kit. A notice is worth sending when a long job finishes or fails, when you are blocked until the owner acts, or when a choice belongs to the owner. Routine turns and progress chatter do not qualify. If the `cresset` MCP server is connected, call its tools; without it, run `cresset-notify.sh send --sender NAME --title T ...` from the shell. Give any alert that can fire more than once a `fingerprint` so its repeats share one key. Keep tokens, passwords, and other credentials out of the title, description, and body.

## Agent quick start

Cresset routes alerts through the owner's configured channels, including Telegram, Discord, BlueBubbles iMessage, Web Push, Windows and macOS notifications, email, and Microsoft Teams. Call cresset_channels to check available channels and cresset_route_preview to see where a particular event goes. Call cresset_status first to see your scope and the name Cresset knows you by. To report something, call cresset_notify with a title of up to 120 characters, a description of up to 1000, and a severity from critical to transactional, where info is the default. Posts from you with the same host, component, and class merge into one open event with a count. To get a human decision, call cresset_ask with a project, a title, and two to eight options, and set external_ref so a retry does not ask the owner twice. Read the answer later by passing the returned id to cresset_get_event. An agent token can also list, acknowledge, snooze, resolve, and investigate events from every source. You cannot change routing directly: test your edits with cresset_route_preview, then send the same changes to cresset_route_propose, and the owner approves or rejects them in the console. Never put credentials in event text. Call cresset_docs for the full guide.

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

## Claude Code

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

## Scripts and other tools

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
