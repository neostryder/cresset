#!/usr/bin/env python3
"""Cresset client kit, Python edition: one file, standard library only.

Sends events and decisions to a Cresset instance with a per-sender mode (direct, both, cresset),
a fallback to the sender's old path, and a local spool that retries in order. The Node edition
(cresset-notify.mjs) has the same command line, the same config file, and the same spool format.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from urllib.parse import urlencode

VERSION = "1.0.0"
MODES = ("direct", "both", "cresset")
SEVERITIES = {"critical": 1, "error": 2, "warning": 3, "info": 4, "transactional": 5}
SEVERITY_NAMES = {v: k for k, v in SEVERITIES.items()}
EVENT_FIELDS = ("host", "component", "class", "severity", "title", "description", "kind", "scope", "category",
                "project", "repo", "next_step", "link", "fingerprint", "thread_key", "interrupt", "body", "count",
                "recovers", "recovers_class")
ASK_FIELDS = ("project", "title", "description", "options", "external_ref", "expires_at", "default_option",
              "default_at", "allow_text", "urgent", "escalate_min", "only")
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
USER_AGENT = "cresset-client-kit/" + VERSION
LOCK_STALE_SECONDS = 120


class NetworkError(Exception):
    """The request could not be completed: no connection, a timeout, a server error, or a refused token."""


class Rejected(Exception):
    """Cresset refused the payload itself, so retrying the same payload cannot help."""

    def __init__(self, status, detail):
        super().__init__("rejected with HTTP %s" % status)
        self.status = status
        self.detail = detail


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def home_dir():
    return os.environ.get("CRESSET_HOME") or os.path.join(os.path.expanduser("~"), ".cresset")


def config_path():
    return os.environ.get("CRESSET_CONFIG") or os.path.join(home_dir(), "cresset.json")


def expand(path):
    return os.path.expanduser(path) if isinstance(path, str) else path


def load_config(path=None, optional=False):
    path = path or config_path()
    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            cfg = json.load(handle)
    except FileNotFoundError:
        if optional:
            return {"_path": path}
        raise SystemExit("The notification config could not be read.") from None
    except OSError:
        raise SystemExit("The notification config could not be read.") from None
    except ValueError:
        raise SystemExit("The notification config is not valid JSON.") from None
    if not isinstance(cfg, dict):
        raise SystemExit("The notification config must hold a JSON object.")
    cfg["_path"] = path
    return cfg


def sender_config(cfg, name):
    """Merge the top-level settings with one sender's entry. The mode is validated here."""
    senders = cfg.get("senders") or {}
    entry = senders.get(name) or {}
    merged = {k: v for k, v in cfg.items() if k not in ("senders", "_path")}
    merged.update(entry)
    merged["name"] = name
    default_mode = "cresset" if merged.get("url") and merged.get("token_key") else "direct"
    merged["mode"] = entry.get("mode") or cfg.get("default_mode") or default_mode
    if merged["mode"] not in MODES:
        raise SystemExit("The mode for %s is invalid." % name)
    if cfg.get("remote_config") is False:
        merged["remote_config"] = False
    merged["_has_entry"] = name in senders
    merged["_config"] = os.path.abspath(cfg.get("_path", config_path()))
    merged["_dir"] = os.path.dirname(merged["_config"])
    return merged


def spool_dir(sender):
    return expand(sender.get("spool_dir")) or os.path.join(sender["_dir"], "spool")


def compare_log_path(sender):
    return expand(sender.get("compare_log")) or os.path.join(sender["_dir"], "compare.log")


def severity_number(value):
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("severity must be 1 to 5 or a name")
    if isinstance(value, int):
        number = value
    elif isinstance(value, str) and value.strip().isdigit():
        number = int(value)
    elif isinstance(value, str) and value.strip().lower() in SEVERITIES:
        number = SEVERITIES[value.strip().lower()]
    else:
        raise ValueError("severity must be 1 to 5 or one of: " + ", ".join(SEVERITIES))
    if not 1 <= number <= 5:
        raise ValueError("severity must be 1 to 5")
    return number


def clip(text, limit):
    text = "" if text is None else str(text)
    text = "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32 and ord(ch) != 127)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def build_event(fields, sender):
    """Fill defaults, clamp lengths, and return the REST payload for POST /v1/events."""
    base = dict(sender.get("defaults") or {})
    base.update({k: v for k, v in fields.items() if v is not None})
    title = clip(base.get("title"), 120).strip()
    if not title:
        raise ValueError("an event needs a title")
    event = {
        "host": clip(base.get("host") or socket.gethostname(), 120),
        "component": clip(base.get("component") or sender["name"], 120),
        "class": clip(base.get("class") or "notice", 120),
        "severity": severity_number(base.get("severity") if base.get("severity") is not None else base.get("tier")) or 4,
        "title": title,
        "description": clip(base.get("description") or title, 1000),
    }
    for key in ("kind", "scope", "category", "project", "repo", "next_step", "link", "fingerprint", "thread_key"):
        if base.get(key) not in (None, ""):
            event[key] = clip(base[key], 500 if key == "link" else 256)
    if base.get("body"):
        event["body"] = clip(base["body"], 8000)
    mail = base.get("mail")
    if isinstance(mail, dict) and (mail.get("html") or mail.get("text")):
        event["mail"] = {key: mail[key] for key in ("html", "text", "attachments", "subject") if mail.get(key)}
    if base.get("interrupt") is not None:
        event["interrupt"] = bool(base["interrupt"])
    if base.get("count"):
        event["count"] = int(base["count"])
    # A recovery: this event ends earlier open events of the same sender, so Cresset resolves them instead of opening a new warning.
    for key in ("recovers", "recovers_class"):
        value = base.get(key)
        items = [value] if isinstance(value, str) else list(value or [])
        items = [clip(item, 256) for item in items if item not in (None, "")]
        if items:
            event[key] = items[:10]
    return event


def event_key(event, sender_name):
    """The key that de-duplicates spooled events: the caller's fingerprint, else a hash of the content."""
    if event.get("fingerprint"):
        return "fp:" + event["fingerprint"]
    text = "\x1f".join(str(event.get(k, "")) for k in ("host", "component", "class", "title", "description"))
    return "id:" + hashlib.sha256((sender_name + "\x1f" + text).encode("utf-8")).hexdigest()[:32]


def run_command(argv, timeout, stdin_text=None, env=None):
    result = subprocess.run(argv, input=stdin_text, capture_output=True, text=True, encoding="utf-8", errors="replace",
                            timeout=timeout, creationflags=NO_WINDOW, env=env)
    return result


def get_token(sender, runner=None):
    """Read the token at send time from the environment variable named by the key, else the secret command.

    The value is returned to the caller and never stored, logged, or printed by this file.
    """
    key = sender.get("token_key")
    if not key:
        raise NetworkError("no token_key is configured")
    value = os.environ.get(key)
    if not value:
        command = sender.get("secret_command")
        if not command or not isinstance(command, list):
            raise NetworkError("no secret_command is configured and %s is not set" % key)
        argv = [expand(part.replace("{key}", key)) for part in command]
        try:
            result = (runner or run_command)(argv, float(sender.get("secret_timeout_seconds", 20)))
        except (OSError, subprocess.SubprocessError) as error:
            raise NetworkError("the secret command could not run: %s" % type(error).__name__)
        if result.returncode != 0:
            raise NetworkError("the secret command failed with exit code %s" % result.returncode)
        value = result.stdout
    value = (value or "").strip()
    if not value or any(ch.isspace() for ch in value):
        raise NetworkError("the secret store returned no usable token for %s" % key)
    return value


def http_post(base_url, path, token, payload, timeout):
    """POST JSON. Returns (status, body). Raises NetworkError for anything worth retrying, Rejected for a refused payload."""
    request = urllib.request.Request(
        base_url.rstrip("/") + path, data=json.dumps(payload).encode("utf-8"), method="POST",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json", "User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            status = response.status
    except urllib.error.HTTPError as error:
        status = error.code
        raw = error.read()
        body = _safe_response(raw, token)
        if status in (400, 404, 409, 413, 422):
            raise Rejected(status, body)
        raise NetworkError("The notification relay answered HTTP %s" % status)
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise NetworkError("could not reach the notification relay (%s)" % type(error).__name__)
    return status, _safe_response(raw, token)


def http_put_file(base_url, path, token, data, timeout):
    """PUT raw bytes. Returns (status, body). Raises NetworkError for anything worth retrying, Rejected for a refused file."""
    request = urllib.request.Request(
        base_url.rstrip("/") + path, data=data, method="PUT",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/octet-stream", "User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            status = response.status
    except urllib.error.HTTPError as error:
        status = error.code
        body = _safe_response(error.read(), token)
        if status in (400, 404, 409, 413, 415, 422, 429):
            raise Rejected(status, body)
        raise NetworkError("The notification relay answered HTTP %s" % status)
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise NetworkError("could not reach the notification relay (%s)" % type(error).__name__)
    return status, _safe_response(raw, token)


def safe_file_name(name):
    return re.sub(r"[^A-Za-z0-9._-]", "-", os.path.basename(name)).lstrip("._-") or "file"


def upload_file(sender, path, transport=None, token=None, private=False):
    """Hand a local file (a PDF or an image, up to 5 MiB) to Cresset and return its public link: {"url", "bytes", "expires_at", ...}.

    A private file has no public link: the result carries its "id" and a null "url", and only a report's email delivery reads it."""
    with open(path, "rb") as handle:
        data = handle.read()
    return upload_bytes(sender, safe_file_name(path), data, transport=transport, token=token, private=private)


def upload_bytes(sender, name, data, transport=None, token=None, private=False):
    token = token or get_token(sender)
    query = "?private=1" if private else ""
    status, body = (transport or http_put_file)(sender["url"], "/v1/files/" + name + query, token, data,
                                               float(sender.get("upload_timeout_seconds", 60)))
    if private:
        if not isinstance(body.get("id"), str):
            raise NetworkError("The notification relay returned no id for the file")
    elif not isinstance(body.get("url"), str):
        raise NetworkError("The notification relay returned no link for the file")
    return body


def upload_report(sender, html=None, text=None, attachments=(), subject=None, transport=None, token=None):
    """Upload a report's parts as private files and return the "mail" field for an event: {"html", "text", "attachments", "subject"} with file ids.

    html and text are strings; attachments are local paths (up to three). Raises NetworkError or Rejected when any upload fails,
    so a caller never posts an event that points at a file Cresset does not have."""
    if html is None and text is None:
        raise ValueError("a report needs an html or a text body")
    mail = {}
    if html is not None:
        mail["html"] = upload_bytes(sender, "report.html", html.encode("utf-8"), transport, token, private=True)["id"]
    if text is not None:
        mail["text"] = upload_bytes(sender, "report.txt", text.encode("utf-8"), transport, token, private=True)["id"]
    if attachments:
        mail["attachments"] = [upload_file(sender, path, transport, token, private=True)["id"] for path in attachments]
    if subject:
        mail["subject"] = clip(subject, 200).strip()
    return mail


def _safe_response(raw, token):
    try:
        parsed = json.loads(raw.decode("utf-8", "replace"))
        if isinstance(parsed, dict) and json.dumps(token)[1:-1] not in json.dumps(parsed):
            return parsed
        return {}
    except ValueError:
        return {}


def _valid_remote(entry):
    return isinstance(entry, dict) and entry.get("mode") in MODES and isinstance(entry.get("known"), bool)


def _remote_seconds(value, default):
    if type(value) in (int, float) and 0 <= value and value != math.inf:
        return value
    return default


def _read_remote_cache(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            value = json.load(handle)
            return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _lock_file(path):
    for _ in range(2):
        try:
            with open(path, "x", encoding="ascii") as handle:
                handle.write(str(os.getpid()))
            return lambda: os.path.exists(path) and os.remove(path)
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(path) > LOCK_STALE_SECONDS:
                    os.remove(path)
                    continue
            except OSError:
                pass
            return None
        except OSError:
            return None
    return None


def _save_remote_entry(path, name, entry, deadline):
    lock = path + ".lock"
    release = _lock_file(lock)
    while release is None and os.path.exists(lock) and time.monotonic() + 0.005 < deadline:
        time.sleep(0.005)
        release = _lock_file(lock)
    if release is None:
        return
    temporary = path + ".tmp"
    try:
        cache = _read_remote_cache(path)
        cache[name] = entry
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump(cache, handle, separators=(",", ":"))
        os.replace(temporary, path)
    finally:
        try:
            if os.path.exists(temporary):
                os.remove(temporary)
        finally:
            release()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _resolve_mode(sender, token=None, refresh=False):
    def result(remote, entry=None):
        use_remote = entry is not None and (entry["known"] or sender.get("_has_entry") is False)
        return (entry["mode"] if use_remote else sender["mode"], "remote" if use_remote else "local", remote, token)

    if sender.get("remote_config") is False or os.environ.get("CRESSET_REMOTE_CONFIG") == "0":
        return result("off")
    if not sender.get("url") or (not token and not sender.get("token_key")):
        return result("none")

    cached = None
    release = None
    try:
        ttl = _remote_seconds(sender.get("remote_ttl_seconds"), 600)
        path = os.path.join(sender["_dir"], "remote-config.json")
        digest = hashlib.sha256(sender["name"].encode("utf-8")).hexdigest()
        attempt = os.path.join(sender["_dir"], ".remote-config-" + digest)

        def read_cached():
            entry = _read_remote_cache(path).get(sender["name"])
            if _valid_remote(entry) and isinstance(entry.get("fetched_at"), str):
                try:
                    fetched = datetime.fromisoformat(entry["fetched_at"].replace("Z", "+00:00"))
                    if fetched.tzinfo is not None:
                        return entry, fetched.timestamp()
                except (ValueError, OSError, OverflowError):
                    pass
            return None, 0

        cached, fetched_at = read_cached()
        if not refresh and cached and time.time() - fetched_at < ttl:
            return result("cached", cached)
        timeout = min(_remote_seconds(sender.get("remote_timeout_seconds"), 1.5), 2147483.647)
        deadline = time.monotonic() + timeout
        lock = attempt + ".lock"
        try:
            os.makedirs(sender["_dir"], exist_ok=True)
        except OSError:
            pass
        release = _lock_file(lock)
        while release is None and os.path.exists(lock) and time.monotonic() + 0.005 < deadline:
            time.sleep(0.005)
            release = _lock_file(lock)
        cached, fetched_at = read_cached()
        if not refresh and cached and time.time() - fetched_at < ttl:
            return result("cached", cached)
        if release is None and os.path.exists(lock):
            return result("failed", cached)
        # Failed lookups get their own cooldown so the last good answer keeps its timestamp.
        if not refresh and os.path.exists(attempt) and time.time() - os.path.getmtime(attempt) < ttl:
            return result("failed", cached)

        answer = None
        done = threading.Event()

        def fetch():
            nonlocal token, answer
            try:
                if not token:
                    secret_timeout = float(sender.get("secret_timeout_seconds", 20))
                    token = get_token({**sender, "secret_timeout_seconds": min(secret_timeout, deadline - time.monotonic())})
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return
                url = sender["url"].rstrip("/") + "/v1/sender-config?" + urlencode({"sender": sender["name"]})
                request = urllib.request.Request(url, headers={"Authorization": "Bearer " + token, "User-Agent": USER_AGENT})
                with urllib.request.build_opener(_NoRedirect()).open(request, timeout=remaining) as response:
                    if response.status == 200:
                        answer = json.load(response)
            except Exception:
                pass
            finally:
                done.set()

        # DNS and slow response bodies can outlast a socket timeout.
        threading.Thread(target=fetch, daemon=True).start()
        if done.wait(max(0, deadline - time.monotonic())) and _valid_remote(answer):
            entry = {"mode": answer["mode"], "known": answer["known"], "fetched_at": now_iso()}
            try:
                _save_remote_entry(path, sender["name"], entry, deadline)
                if os.path.exists(attempt):
                    os.remove(attempt)
            except OSError:
                pass
            return result("fetched", entry)
        with open(attempt, "w", encoding="ascii"):
            pass
        return result("failed", cached)
    except Exception:
        return result("failed", cached)
    finally:
        if release is not None:
            try:
                release()
            except OSError:
                pass


class Spool:
    """A directory of one JSON file per pending item. File names sort in arrival order."""

    def __init__(self, directory):
        self.dir = directory
        self.rejected = os.path.join(directory, "rejected")

    def ensure(self):
        os.makedirs(self.rejected, exist_ok=True)

    def entries(self):
        try:
            names = sorted(n for n in os.listdir(self.dir) if n.endswith(".json"))
        except FileNotFoundError:
            return []
        out = []
        for name in names:
            path = os.path.join(self.dir, name)
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    out.append((path, json.load(handle)))
            except (OSError, ValueError):
                # An unreadable file is set aside, never deleted, and never blocks the queue.
                self._reject(path, {"error": "unreadable spool file"})
        return out

    def add(self, kind, sender_name, key, payload, fallback_delivered):
        """Add an item, or fold it into an existing item with the same key (their counts add)."""
        self.ensure()
        for path, entry in self.entries():
            if entry.get("key") == key and entry.get("sender") == sender_name and entry.get("kind") == kind:
                if kind == "event":
                    entry["payload"]["count"] = int(entry["payload"].get("count", 1)) + int(payload.get("count", 1))
                    entry["fallback_delivered"] = bool(entry.get("fallback_delivered")) or fallback_delivered
                    self._write(path, entry)
                return path
        name = "%020d-%s.json" % (time.time_ns(), uuid.uuid4().hex[:8])
        path = os.path.join(self.dir, name)
        self._write(path, {"v": 1, "kind": kind, "sender": sender_name, "key": key, "created": now_iso(),
                           "attempts": 0, "fallback_delivered": fallback_delivered, "payload": payload})
        return path

    def _write(self, path, entry):
        temp = path + ".tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(entry, handle, ensure_ascii=True)
        os.replace(temp, path)

    def _reject(self, path, detail):
        """Move a file to rejected/ with a .why note beside it. Nothing is ever deleted."""
        self.ensure()
        target = os.path.join(self.rejected, os.path.basename(path))
        with open(target + ".why", "w", encoding="utf-8") as handle:
            json.dump(detail, handle, ensure_ascii=True)
        try:
            os.replace(path, target)
        except OSError:
            pass

    def park(self, kind, sender_name, key, payload, detail):
        """Keep a payload Cresset refused, with the reason. It is never retried."""
        self.ensure()
        name = "%020d-%s.json" % (time.time_ns(), uuid.uuid4().hex[:8])
        target = os.path.join(self.rejected, name)
        self._write(target, {"v": 1, "kind": kind, "sender": sender_name, "key": key, "created": now_iso(), "payload": payload})
        with open(target + ".why", "w", encoding="utf-8") as handle:
            json.dump(detail, handle, ensure_ascii=True)

    def complete(self, path):
        os.remove(path)

    def reject(self, path, detail):
        self._reject(path, detail)

    def bump(self, path, entry):
        entry["attempts"] = int(entry.get("attempts", 0)) + 1
        self._write(path, entry)

    def count(self):
        rejected = [n for n in os.listdir(self.rejected) if n.endswith(".json")] if os.path.isdir(self.rejected) else []
        return len(self.entries()), len(rejected)

    def lock(self):
        """Take the drain lock without waiting. Returns a release function, or None when another run holds it."""
        self.ensure()
        return _lock_file(os.path.join(self.dir, ".drain.lock"))


def endpoint_for(kind):
    return "/v1/events" if kind == "event" else "/v1/decisions"


def drain_spool(sender, transport=None, token=None):
    mode, _, _, token = _resolve_mode(sender, token)
    if mode == "direct":
        return {"sent": 0, "rejected": 0, "remaining": len(Spool(spool_dir(sender)).entries()), "blocked": False}
    return _retry_spool(sender, transport, token)


def _peer_sender(sender, name):
    """The other sender that queued an item in a shared spool, with its token, or None when this run cannot post as it."""
    try:
        cfg = load_config(sender.get("_config"))
        if name not in (cfg.get("senders") or {}):
            return None
        peer = sender_config(cfg, name)
        if peer["mode"] == "direct" or not peer.get("url") or spool_dir(peer) != spool_dir(sender):
            return None
        return peer, get_token(peer)
    except (NetworkError, SystemExit):
        return None


def _retry_spool(sender, transport=None, token=None):
    """Send spooled items oldest first. Stops at the first retryable failure so order is kept.

    Senders share a spool folder, and Cresset names an event's source after the token that posts it, so each item goes out as the
    sender that queued it. An item whose sender cannot be loaded here stays queued for that sender's own run.

    Returns {"sent": n, "rejected": n, "remaining": n, "blocked": bool}.
    """
    spool = Spool(spool_dir(sender))
    release = spool.lock()
    if release is None:
        return {"sent": 0, "rejected": 0, "remaining": len(spool.entries()), "blocked": False, "busy": True}
    sent = rejected = 0
    blocked = False
    try:
        entries = spool.entries()
        own = sender.get("name")
        if any(entry.get("sender", own) == own for _, entry in entries):
            try:
                token = token or get_token(sender)
            except NetworkError:
                return {"sent": 0, "rejected": 0, "remaining": len(entries), "blocked": True}
        peers = {}
        for path, entry in entries:
            owner = entry.get("sender", own)
            if owner == own:
                poster, secret = sender, token
            else:
                if owner not in peers:
                    peers[owner] = _peer_sender(sender, owner)
                if peers[owner] is None:
                    continue
                poster, secret = peers[owner]
            try:
                (transport or http_post)(poster["url"], endpoint_for(entry["kind"]), secret, entry["payload"],
                                         float(poster.get("timeout_seconds", 4)))
                spool.complete(path)
                sent += 1
            except Rejected as error:
                spool.reject(path, {"status": error.status, "detail": error.detail})
                rejected += 1
            except NetworkError:
                spool.bump(path, entry)
                blocked = True
                break
        return {"sent": sent, "rejected": rejected, "remaining": len(spool.entries()), "blocked": blocked}
    finally:
        release()


def expand_placeholders(argv, event):
    values = {k: str(v) for k, v in event.items()}
    values["severity_name"] = SEVERITY_NAMES.get(event.get("severity"), "info")
    out = []
    for part in argv:
        for key, value in values.items():
            part = part.replace("{" + key + "}", value)
        out.append(expand(part))
    return out


def run_fallback(sender, event, callback=None):
    """Run the sender's old path. A callback wins over a configured command. Returns {ok, ms, exit}."""
    started = time.time()
    if callback is not None:
        try:
            ok = callback(event) is not False
        except Exception as error:
            return {"ok": False, "ms": int((time.time() - started) * 1000), "error": type(error).__name__}
        return {"ok": ok, "ms": int((time.time() - started) * 1000)}
    command = sender.get("fallback")
    if not command:
        return {"ok": False, "ms": 0, "configured": False}
    env = dict(os.environ)
    env["CRESSET_EVENT_JSON"] = json.dumps(event, ensure_ascii=True)
    try:
        result = run_command(expand_placeholders(command, event), float(sender.get("fallback_timeout_seconds", 60)),
                             stdin_text=env["CRESSET_EVENT_JSON"], env=env)
    except (OSError, subprocess.SubprocessError) as error:
        return {"ok": False, "ms": int((time.time() - started) * 1000), "error": type(error).__name__}
    return {"ok": result.returncode == 0, "ms": int((time.time() - started) * 1000), "exit": result.returncode}


def try_cresset(sender, kind, payload, transport=None, token=None):
    """One attempt at Cresset. Returns {ok, ms, status, id, ...}; never raises for network trouble."""
    started = time.time()
    out = {"ok": False, "ms": 0}
    try:
        token = token or get_token(sender)
        status, body = (transport or http_post)(sender["url"], endpoint_for(kind), token, payload,
                                                float(sender.get("timeout_seconds", 4)))
        out.update(ok=True, status=status)
        for key in ("id", "deduped", "delivered"):
            if key in body:
                out[key] = body[key]
    except Rejected as error:
        out.update(rejected=True, status=error.status, error="rejected")
    except NetworkError as error:
        out.update(error=str(error))
    out["ms"] = int((time.time() - started) * 1000)
    return out


def append_compare(sender, record):
    path = compare_log_path(sender)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\n")


def deliver(sender, kind, payload, fallback=None, transport=None, token=None):
    """The one place the three modes are implemented. kind is "event" or "ask".

    cresset: drain the spool, then try Cresset. On failure run the old path and spool the item.
    both: run the old path and Cresset, spool a Cresset failure, and log one comparison line.
    direct: run the old path only.
    Returns a result dict with the keys mode, delivered, cresset, direct, and spooled.
    """
    mode, mode_source, _, token = _resolve_mode(sender, token)
    name = sender["name"]
    key = event_key(payload, name) if kind == "event" else "ref:" + payload["external_ref"]
    spool = Spool(spool_dir(sender))
    result = {"mode": mode, "sender": name, "delivered": False, "spooled": False}
    event_for_fallback = payload if kind == "event" else {**payload, "severity": 4}

    if mode == "direct":
        direct = run_fallback(sender, event_for_fallback, fallback)
        result.update(direct=direct, delivered=direct["ok"])
        return result

    if mode == "both":
        direct = run_fallback(sender, event_for_fallback, fallback)
        drained = _retry_spool(sender, transport, token)
        cresset = try_cresset(sender, kind, payload, transport, token) if not drained.get("blocked") else \
            {"ok": False, "ms": 0, "error": "The spool is blocked because the notification relay is unreachable"}
        if cresset.get("rejected"):
            spool.park(kind, name, key, payload, {"status": cresset.get("status")})
        elif not cresset["ok"]:
            spool.add(kind, name, key, payload, direct["ok"])
            result["spooled"] = True
        result.update(direct=direct, cresset=cresset, delivered=direct["ok"] or cresset["ok"])
        append_compare(sender, {"ts": now_iso(), "sender": name, "mode": mode, "mode_source": mode_source, "kind": kind,
                                "key": key, "title": payload.get("title"), "direct": direct, "cresset": cresset,
                                "spooled": result["spooled"]})
        return result

    drained = _retry_spool(sender, transport, token)
    if drained.get("blocked"):
        cresset = {"ok": False, "ms": 0, "error": "The spool is blocked because the notification relay is unreachable"}
    else:
        cresset = try_cresset(sender, kind, payload, transport, token)
    result["cresset"] = cresset
    if cresset["ok"]:
        result["delivered"] = True
        return result
    direct = run_fallback(sender, event_for_fallback, fallback)
    result["direct"] = direct
    result["delivered"] = direct["ok"]
    if cresset.get("rejected"):
        spool.park(kind, name, key, payload, {"status": cresset.get("status")})
    else:
        spool.add(kind, name, key, payload, direct["ok"])
        result["spooled"] = True
    return result


def send_event(fields, sender_name, cfg=None, fallback=None, transport=None, token=None):
    if cfg is None:
        cfg = load_config(optional=callable(fallback))
    sender = sender_config(cfg, sender_name)
    return deliver(sender, "event", build_event(fields, sender), fallback, transport, token)


def build_ask(fields, sender):
    base = dict(sender.get("defaults") or {})
    base.update({k: v for k, v in fields.items() if v is not None})
    options = base.get("options") or []
    if not 2 <= len(options) <= 8:
        raise ValueError("a decision needs two to eight options")
    ask = {"project": clip(base.get("project") or sender["name"], 120), "title": clip(base.get("title"), 120).strip(),
           "options": [dict({"id": clip(o["id"], 40), "label": clip(o["label"], 60)}, **({"emoji": clip(o["emoji"], 16)} if o.get("emoji") else {}))
                       for o in options],
           "external_ref": clip(base.get("external_ref") or "ask-" + uuid.uuid4().hex, 200)}
    if not ask["title"]:
        raise ValueError("a decision needs a title")
    for key in ("description", "expires_at", "default_option", "default_at"):
        if base.get(key):
            ask[key] = clip(base[key], 1000)
    if base.get("allow_text") is not None:
        ask["allow_text"] = bool(base["allow_text"])
    if base.get("urgent"):
        ask["urgent"] = True
    if base.get("only"):
        ask["only"] = clip(base["only"], 20)
    if base.get("escalate_min") not in (None, ""):
        try:
            minutes = int(base["escalate_min"])
        except (TypeError, ValueError):
            minutes = -1
        if not 0 <= minutes <= 1440:
            raise ValueError("escalate_min must be a whole number of minutes from 0 to 1440")
        ask["escalate_min"] = minutes
    return ask


def ask_decision(fields, sender_name, cfg=None, fallback=None, transport=None, token=None):
    if cfg is None:
        cfg = load_config(optional=callable(fallback))
    sender = sender_config(cfg, sender_name)
    return deliver(sender, "ask", build_ask(fields, sender), fallback, transport, token)


def adapt_hook(kind, text, sender):
    """Turn a Claude Code or Codex hook payload into event fields. Returns None when the sender turns that hook off."""
    try:
        data = json.loads(text) if text and text.strip() else {}
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    if kind == "claude":
        name = data.get("hook_event_name") or "Notification"
        if name == "Stop":
            if not sender.get("stop_notice", False):
                return None
            return {"component": "claude-code", "class": "turn-ended", "category": "workitem", "severity": 4,
                    "title": "Claude finished a turn", "description": "A Claude Code session ended its turn.",
                    "fingerprint": None}
        kind_name = data.get("notification_type") or "notification"
        severity = 4 if kind_name == "idle_prompt" else 3
        return {"component": "claude-code", "class": "needs-input", "category": "workitem", "severity": severity,
                "title": "Claude needs your input",
                "description": data.get("message") or "A Claude Code session is waiting for you.",
                "project": os.path.basename((data.get("cwd") or "").rstrip("/\\")) or None}
    if kind == "codex":
        return {"component": "codex", "class": "turn-ended", "category": "workitem", "severity": 4,
                "title": "Codex finished a turn",
                "description": str(data.get("last-assistant-message") or "A Codex turn ended.")[:300],
                "project": os.path.basename((data.get("cwd") or "").rstrip("/\\")) or None}
    raise ValueError("unknown hook kind " + kind)


def parse_args(argv):
    parser = argparse.ArgumentParser(prog="notification-client", description="Send events and decisions with a fallback and a spool.")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("send", "ask"):
        p = sub.add_parser(name)
        p.add_argument("--sender", required=True)
        p.add_argument("--title")
        p.add_argument("--description")
        p.add_argument("--project")
        p.add_argument("--from-hook", choices=("claude", "codex"))
        p.add_argument("payload", nargs="?", help="a hook payload as JSON text (Codex passes it as the last argument)")
        if name == "send":
            for field in ("host", "component", "class", "kind", "scope", "category", "link", "fingerprint", "repo",
                          "next_step", "thread_key", "body"):
                p.add_argument("--" + field.replace("_", "-"), dest=field)
            p.add_argument("--recovers", action="append", help="fingerprint of an open event of this sender that this event ends (repeatable)")
            p.add_argument("--recovers-class", action="append", dest="recovers_class", help="class of an open event for the same host and component that this event ends (repeatable)")
            p.add_argument("--severity")
            p.add_argument("--tier", dest="severity")
            p.add_argument("--attach", help="a PDF or image to upload; its public link becomes the event's link")
        else:
            p.add_argument("--option", action="append", default=[])
            p.add_argument("--ref", dest="external_ref")
            p.add_argument("--default", dest="default_option")
            p.add_argument("--default-at", dest="default_at")
            p.add_argument("--urgent", action="store_true", help="send the iMessage step at once instead of after the wait")
            p.add_argument("--only", choices=["imessage"], help="To ask a question over iMessage alone, set this to imessage.")
            p.add_argument("--escalate-min", dest="escalate_min", help="minutes to wait before the iMessage step, 0 to 1440; 0 means never")
    drain = sub.add_parser("drain")
    drain.add_argument("--sender", required=True)
    status = sub.add_parser("status")
    status.add_argument("--sender", required=True)
    status.add_argument("--refresh", action="store_true")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv if argv is not None else sys.argv[1:])
    cfg = load_config()
    sender = sender_config(cfg, args.sender)
    if args.command == "drain":
        print(json.dumps(drain_spool(sender)))
        return 0
    if args.command == "status":
        mode, _, remote, token = _resolve_mode(sender, refresh=args.refresh)
        pending, rejected = Spool(spool_dir(sender)).count()
        try:
            token_length = len(token or get_token(sender))
        except NetworkError as error:
            token_length = "unavailable: " + str(error)
        print(json.dumps({"sender": args.sender, "mode": sender["mode"], "local_mode": sender["mode"], "effective_mode": mode,
                          "remote": remote, "url": sender.get("url"), "token_key": sender.get("token_key"),
                          "token_length": token_length, "pending": pending, "rejected": rejected, "config": cfg["_path"],
                          "fallback_configured": bool(sender.get("fallback"))}))
        return 0
    fields = {k: getattr(args, k, None) for k in (*EVENT_FIELDS, "external_ref", "default_option", "default_at", "urgent", "escalate_min", "only") if hasattr(args, k)}
    if args.from_hook:
        text = args.payload if args.payload is not None else ("" if sys.stdin.isatty() else sys.stdin.read())
        adapted = adapt_hook(args.from_hook, text, sender)
        if adapted is None:
            return 0
        fields = {**adapted, **{k: v for k, v in fields.items() if v is not None}}
    try:
        if args.command == "send":
            event = build_event(fields, sender)
            attached = None
            attach_token = None
            if args.attach:
                mode, _, _, attach_token = _resolve_mode(sender)
                if mode != "direct":
                    try:
                        attached = upload_file(sender, args.attach, token=attach_token)
                    except (NetworkError, Rejected, OSError) as error:
                        # Nothing is sent or spooled, so a retry cannot post the event twice.
                        print(json.dumps({"mode": mode, "sender": args.sender, "delivered": False, "spooled": False,
                                          "attach": {"ok": False, "error": str(error)}}))
                        return 1
                    if not event.get("link"):
                        event["link"] = attached["url"]
            result = deliver(sender, "event", event, token=attach_token)
            if attached:
                result["attach"] = {"ok": True, "url": attached["url"], "bytes": attached.get("bytes")}
        else:
            options = []
            for entry in args.option:
                ident, _, label = entry.partition("=")
                if not ident or not label:
                    raise ValueError("--option must look like id=Label")
                options.append({"id": ident, "label": label})
            fields["options"] = options
            result = deliver(sender, "ask", build_ask(fields, sender))
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0 if result["delivered"] else 1


if __name__ == "__main__":
    sys.exit(main())
