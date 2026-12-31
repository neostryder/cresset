"""Unit tests for the Python edition of the Cresset client kit. Run: python clients/test_cresset_notify.py"""
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cresset_notify as kit  # noqa: E402

SECRET = "fake-token-placeholder-0123456789ABCDEFGHIJKL"


def ok(url, path, token, payload, timeout):
    return 201, {"id": "e1", "deduped": False, "delivered": True}


def down(url, path, token, payload, timeout):
    raise kit.NetworkError("could not reach Cresset (URLError)")


class KitCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="cresset-kit-py-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    def sender(self, mode, **extra):
        cfg = {"_path": os.path.join(self.dir, "cresset.json"), "url": "https://cresset.test", "token_key": "KIT_TEST_TOKEN",
               "remote_config": False, "timeout_seconds": 1, "senders": {"s": dict(mode=mode, **extra)}}
        return kit.sender_config(cfg, "s")

    def event(self, title, **extra):
        return kit.build_event(dict(title=title, host="h", component="c", **{"class": "k"}, **extra), self.sender("cresset"))

    def spool(self):
        return kit.Spool(os.path.join(self.dir, "spool"))


class BuildTests(KitCase):
    def test_defaults_clamps_and_fingerprint(self):
        built = kit.build_event({"title": "x" * 200, "severity": "warning", "fingerprint": "fp1", "description": "d" * 2000}, self.sender("direct"))
        self.assertEqual(len(built["title"]), 120)
        self.assertEqual(len(built["description"]), 1000)
        self.assertEqual((built["severity"], built["fingerprint"], built["class"]), (3, "fp1", "notice"))
        with self.assertRaises(ValueError):
            kit.build_event({"title": " "}, self.sender("direct"))
        with self.assertRaises(ValueError):
            kit.build_event({"title": "t", "severity": 9}, self.sender("direct"))

    def test_recovery_links_are_lists_capped_at_ten(self):
        self.assertEqual(self.event("back", recovers="fp-down")["recovers"], ["fp-down"])
        built = self.event("back", recovers=["a", "b"], recovers_class=["down"])
        self.assertEqual((built["recovers"], built["recovers_class"]), (["a", "b"], ["down"]))
        self.assertEqual(len(self.event("back", recovers=["fp-%d" % n for n in range(14)])["recovers"]), 10)
        self.assertNotIn("recovers", self.event("plain"))

    def test_event_key(self):
        self.assertEqual(kit.event_key(self.event("a", fingerprint="fp"), "s"), "fp:fp")
        self.assertEqual(kit.event_key(self.event("a"), "s"), kit.event_key(self.event("a"), "s"))
        self.assertNotEqual(kit.event_key(self.event("a"), "s"), kit.event_key(self.event("b"), "s"))

    def test_mode_is_validated(self):
        with self.assertRaises(SystemExit):
            self.sender("sideways")


class ModeTests(KitCase):
    def test_configured_relay_is_the_default(self):
        cfg = {"_path": os.path.join(self.dir, "client.json"), "url": "https://relay.example.com", "token_key": "KIT_TEST_TOKEN", "remote_config": False}
        calls = []
        result = kit.deliver(kit.sender_config(cfg, "s"), "event", self.event("a"), fallback=calls.append, transport=ok, token=SECRET)
        self.assertEqual(result["mode"], "cresset")
        self.assertTrue(result["delivered"])
        self.assertEqual(calls, [])

    def test_missing_config_uses_the_supplied_sender(self):
        calls = []
        with patch.dict(os.environ, {"CRESSET_CONFIG": os.path.join(self.dir, "missing.json")}):
            event = kit.send_event({"title": "Notice"}, "s", fallback=calls.append, transport=down)
            decision = kit.ask_decision({"title": "Pick", "options": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]}, "s", fallback=calls.append, transport=down)
            with self.assertRaises(SystemExit) as error:
                kit.main(["status", "--sender", "s"])
        self.assertNotIn("cresset", str(error.exception).lower())
        self.assertEqual((event["mode"], decision["mode"]), ("direct", "direct"))
        self.assertTrue(event["delivered"] and decision["delivered"])
        self.assertEqual(len(calls), 2)

    def test_direct_runs_only_the_old_path(self):
        calls = []
        result = kit.deliver(self.sender("direct"), "event", self.event("a"), fallback=lambda e: calls.append(e), transport=down, token=SECRET)
        self.assertEqual(len(calls), 1)
        self.assertTrue(result["delivered"])
        self.assertNotIn("cresset", result)

    def test_cresset_mode_does_not_touch_the_old_path_on_success(self):
        calls = []
        result = kit.deliver(self.sender("cresset"), "event", self.event("a"), fallback=lambda e: calls.append(e), transport=ok, token=SECRET)
        self.assertEqual(calls, [])
        self.assertTrue(result["delivered"] and not result["spooled"])

    def test_both_logs_one_comparison_line(self):
        calls = []
        kit.deliver(self.sender("both"), "event", self.event("a"), fallback=lambda e: calls.append(e), transport=ok, token=SECRET)
        self.assertEqual(len(calls), 1)
        with open(os.path.join(self.dir, "compare.log"), encoding="utf-8") as handle:
            lines = handle.read().strip().split("\n")
        self.assertEqual(len(lines), 1)
        record = json.loads(lines[0])
        self.assertTrue(record["direct"]["ok"] and record["cresset"]["ok"])
        self.assertEqual((record["mode"], record["mode_source"]), ("both", "local"))
        self.assertNotIn(SECRET, lines[0])


class RemoteModeTests(KitCase):
    def test_secret_command_shares_the_lookup_deadline(self):
        sender = self.sender("direct", remote_timeout_seconds=0.15, secret_timeout_seconds=8,
                             secret_command=[sys.executable, "-c", "import time; time.sleep(5)"])
        sender["remote_config"] = True
        with patch.dict(os.environ, {"KIT_TEST_TOKEN": "", "CRESSET_REMOTE_CONFIG": "1"}):
            started = time.monotonic()
            result = kit.deliver(sender, "event", self.event("a"), fallback=lambda event: True)
        self.assertLess(time.monotonic() - started, 1.25)
        self.assertEqual((result["mode"], result["delivered"]), ("direct", True))


class SpoolTests(KitCase):
    def test_down_runs_fallback_and_spools(self):
        calls = []
        result = kit.deliver(self.sender("cresset"), "event", self.event("a"), fallback=lambda e: calls.append(e), transport=down, token=SECRET)
        self.assertTrue(result["delivered"] and result["spooled"])
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.spool().count(), (1, 0))

    def test_retry_order_and_blocking(self):
        for title in ("one", "two", "three"):
            kit.deliver(self.sender("cresset"), "event", self.event(title), transport=down, token=SECRET)
        seen = []

        def flaky(url, path, token, payload, timeout):
            seen.append(payload["title"])
            if payload["title"] == "two":
                raise kit.NetworkError("timeout")
            return 201, {}

        drained = kit.drain_spool(self.sender("cresset"), flaky, SECRET)
        self.assertEqual((drained["sent"], drained["remaining"], drained["blocked"]), (1, 2, True))
        self.assertEqual(seen, ["one", "two"])
        seen.clear()
        kit.deliver(self.sender("cresset"), "event", self.event("four"), transport=lambda u, p, t, pl, to: (seen.append(pl["title"]), (201, {}))[1], token=SECRET)
        self.assertEqual(seen, ["two", "three", "four"])
        self.assertEqual(self.spool().count(), (0, 0))

    def test_dedupe_folds_counts(self):
        for index in range(3):
            kit.deliver(self.sender("cresset"), "event", self.event("attempt %d" % index, fingerprint="same"), transport=down, token=SECRET)
        entries = self.spool().entries()
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][1]["payload"]["count"], 3)

    def test_a_retry_posts_as_the_sender_that_queued_it(self):
        path = os.path.join(self.dir, "shared.json")
        entry = {"mode": "cresset", "url": "https://relay.example.com"}
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"remote_config": False, "senders": {"one": dict(entry, token_key="KIT_ONE"), "two": dict(entry, token_key="KIT_TWO")}}, handle)
        cfg = kit.load_config(path)
        one, two = kit.sender_config(cfg, "one"), kit.sender_config(cfg, "two")
        kit.deliver(one, "event", self.event("from one"), transport=down, token="token-one")
        kit.Spool(kit.spool_dir(two)).add("event", "gone", "fp:x", {"title": "from a removed sender"}, False)
        seen = []
        record = lambda u, p, t, pl, to: (seen.append((t, pl["title"])), (201, {}))[1]
        with patch.dict(os.environ, {"KIT_ONE": "token-one"}):
            drained = kit.drain_spool(two, record, "token-two")
        self.assertEqual(seen, [("token-one", "from one")])
        self.assertEqual((drained["sent"], drained["remaining"]), (1, 1))

    def test_refused_payload_is_parked_not_retried(self):
        def refuse(url, path, token, payload, timeout):
            raise kit.Rejected(422, {"error": "invalid"})

        result = kit.deliver(self.sender("cresset"), "event", self.event("a"), fallback=lambda e: True, transport=refuse, token=SECRET)
        self.assertTrue(result["delivered"] and not result["spooled"])
        self.assertEqual(self.spool().count(), (0, 1))

    def test_ask_is_spooled_under_its_ref(self):
        ask = kit.build_ask({"title": "Q", "external_ref": "r1", "options": [{"id": "y", "label": "Yes"}, {"id": "n", "label": "No"}]}, self.sender("cresset"))
        for _ in range(2):
            kit.deliver(self.sender("cresset"), "ask", ask, transport=down, token=SECRET)
        entries = self.spool().entries()
        self.assertEqual(len(entries), 1)
        self.assertEqual((entries[0][1]["kind"], entries[0][1]["key"]), ("ask", "ref:r1"))

    def test_ask_carries_urgent_escalation_and_option_emoji(self):
        options = [{"id": "y", "label": "Yes", "emoji": "\U0001F44D"}, {"id": "n", "label": "No"}]
        ask = kit.build_ask({"title": "Q", "options": options, "urgent": True, "escalate_min": "30"}, self.sender("cresset"))
        self.assertEqual(ask["options"][0]["emoji"], "\U0001F44D")
        self.assertNotIn("emoji", ask["options"][1])
        self.assertEqual((ask["urgent"], ask["escalate_min"]), (True, 30))
        plain = kit.build_ask({"title": "Q", "options": options}, self.sender("cresset"))
        self.assertNotIn("urgent", plain)
        self.assertNotIn("escalate_min", plain)
        with self.assertRaises(ValueError):
            kit.build_ask({"title": "Q", "options": options, "escalate_min": 2000}, self.sender("cresset"))


class TokenTests(KitCase):
    def test_secret_command_runs_each_time(self):
        calls = []

        class Done:
            returncode = 0
            stdout = SECRET + "\n"

        def runner(argv, timeout):
            calls.append(argv)
            return Done()

        sender = self.sender("cresset", secret_command=["store", "get", "{key}"])
        os.environ.pop("KIT_TEST_TOKEN", None)
        self.assertEqual(kit.get_token(sender, runner), SECRET)
        self.assertEqual(kit.get_token(sender, runner), SECRET)
        self.assertEqual(calls, [["store", "get", "KIT_TEST_TOKEN"]] * 2)

    def test_missing_token_is_a_network_error(self):
        os.environ.pop("KIT_TEST_TOKEN", None)
        with self.assertRaises(kit.NetworkError):
            kit.get_token(self.sender("cresset"))


class HookTests(KitCase):
    def test_claude_and_codex_adapters(self):
        s = self.sender("both")
        notice = kit.adapt_hook("claude", json.dumps({"hook_event_name": "Notification", "message": "Approve?", "notification_type": "permission_prompt", "cwd": "/w/app"}), s)
        self.assertEqual((notice["class"], notice["severity"], notice["project"]), ("needs-input", 3, "app"))
        self.assertEqual(kit.adapt_hook("claude", json.dumps({"notification_type": "idle_prompt"}), s)["severity"], 4)
        self.assertIsNone(kit.adapt_hook("claude", json.dumps({"hook_event_name": "Stop"}), s))
        self.assertEqual(kit.adapt_hook("claude", json.dumps({"hook_event_name": "Stop"}), self.sender("both", stop_notice=True))["class"], "turn-ended")
        self.assertEqual(kit.adapt_hook("codex", json.dumps({"last-assistant-message": "Done."}), s)["component"], "codex")


class ReportTests(KitCase):
    def put(self, calls):
        def transport(url, path, token, data, timeout):
            calls.append((path, data))
            name = path.split("/v1/files/")[1].split("?")[0]
            return 201, {"id": ("id-" + name).ljust(22, "x"), "url": None, "private": "private=1" in path}
        return transport

    def test_a_report_uploads_each_part_privately_and_returns_the_mail_field(self):
        pdf = os.path.join(self.dir, "Night 1.pdf")
        with open(pdf, "wb") as handle:
            handle.write(b"%PDF-1.7 body")
        calls = []
        with patch.object(kit, "get_token", return_value=SECRET):
            mail = kit.upload_report(self.sender("cresset"), html="<html></html>", text="plain", attachments=[pdf],
                                     subject="[Hermes cron] INFO: Night", transport=self.put(calls))
        self.assertEqual([path for path, _ in calls], ["/v1/files/report.html?private=1", "/v1/files/report.txt?private=1", "/v1/files/Night-1.pdf?private=1"])
        self.assertEqual(calls[0][1], b"<html></html>")
        self.assertEqual(mail["subject"], "[Hermes cron] INFO: Night")
        self.assertTrue(mail["html"].startswith("id-report.html") and mail["text"].startswith("id-report.txt"))
        self.assertEqual(len(mail["attachments"]), 1)

    def test_a_failed_upload_raises_so_no_event_points_at_a_missing_file(self):
        def refuse(url, path, token, data, timeout):
            raise kit.Rejected(415, {"error": "unsupported_type"})
        with patch.object(kit, "get_token", return_value=SECRET):
            with self.assertRaises(kit.Rejected):
                kit.upload_report(self.sender("cresset"), html="<html></html>", transport=refuse)
        with self.assertRaises(ValueError):
            kit.upload_report(self.sender("cresset"))

    def test_a_private_upload_needs_an_id_and_a_public_one_needs_a_link(self):
        sender = self.sender("cresset")
        with patch.object(kit, "get_token", return_value=SECRET):
            with self.assertRaises(kit.NetworkError):
                kit.upload_bytes(sender, "a.pdf", b"%PDF-", transport=lambda *a: (201, {"id": "x"}))
            with self.assertRaises(kit.NetworkError):
                kit.upload_bytes(sender, "a.pdf", b"%PDF-", transport=lambda *a: (201, {"url": None}), private=True)

    def test_the_event_carries_only_the_mail_keys_it_has(self):
        built = self.event("Report", mail={"html": "h" * 22, "attachments": ["a" * 22], "junk": 1})
        self.assertEqual(built["mail"], {"html": "h" * 22, "attachments": ["a" * 22]})
        self.assertNotIn("mail", self.event("Plain", mail={"subject": "only a subject"}))


if __name__ == "__main__":
    unittest.main()
