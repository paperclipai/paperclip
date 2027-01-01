"""Exercise the shipped client with synthetic responses; never contacts a provider."""
import copy
from contextlib import closing, redirect_stdout
from email.message import Message
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
client_path = Path(sys.argv.pop(1))
spec = importlib.util.spec_from_file_location("muse_client", client_path)
client_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client_module)
BINDING = "10000000-0000-4000-8000-000000000001"
ASSIGNMENT = "20000000-0000-4000-8000-000000000001"
ORIGIN = "https://paperclip.invalid"
SCOPE = {"companyId": "30000000-0000-4000-8000-000000000001", "companyName": "Scoped Company", "agentId": "40000000-0000-4000-8000-000000000001", "agentName": "Personal Muse"}


CREDENTIAL_NAME = "custom.paperclip-muse-" + BINDING

def identity():
    value = {"bindingId": BINDING, "generation": 1, "companyId": SCOPE["companyId"], "agentId": SCOPE["agentId"]}
    if client_module.VERSION == "11": value["supportedClientVersions"] = ["10", "11"]
    return value


class ClientContract(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="muse-client-contract-")
        client_root = Path(self.temporary.name) / ".config/paperclip-muse"
        if client_module.VERSION in ("10", "11"): client_root /= "v" + client_module.VERSION
        self.root_patch = patch.object(client_module, "ROOT", client_root)
        self.root_patch.start()
        self.hook_patch = patch.object(client_module, "HOOK_ROOT", Path(self.temporary.name) / "hooks/scripts")
        self.hook_patch.start()
        self.skill_patch = patch.object(client_module, "SKILL_ROOT", Path(self.temporary.name) / "workspace/skills")
        self.skill_patch.start()
        client_module.ROOT.mkdir(parents=True)
        (client_module.ROOT / "instructions.md").write_text(client_path.with_name("instructions.md").read_text())
        if client_module.VERSION == "11":
            for name in ("client.py", "detector.sh"):
                (client_module.ROOT / name).write_bytes(client_path.with_name(name).read_bytes())
        self.client = client_module.Client(BINDING)
        self.client.configure(ORIGIN, SCOPE)
        self.client.remember_identity(identity())
        self.helper = Mock()
        self.helper.read_json_response.side_effect = lambda response: json.loads(response.read())
        self.authd_patch = patch.object(client_module, "AUTHD", self.helper)
        self.authd_patch.start()

    def tearDown(self):
        self.client.close()
        self.authd_patch.stop()
        self.skill_patch.stop()
        self.hook_patch.stop()
        self.root_patch.stop()
        self.temporary.cleanup()

    def reopen(self):
        self.client.close()
        self.client = client_module.Client(BINDING)

    def test_receiver_profile_and_hook_wrapper_contain_only_public_data(self):
        receiver = json.loads((self.client.directory / "receiver.json").read_text())
        self.assertEqual(receiver, {"version": 1, "origin": ORIGIN, "bindingId": BINDING})
        self.assertFalse((self.client.directory / "signal.json").exists())
        self.assertNotIn("signalToken", self.client.config)
        for path in (self.client.path, self.client.directory / "receiver.json"):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.client.directory.stat().st_mode), 0o700)
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        self.assertEqual(stat.S_IMODE(wrapper.stat().st_mode), 0o700)
        detector_root = ".config/paperclip-muse"
        if client_module.VERSION in ("10", "11"): detector_root += "/v" + client_module.VERSION
        self.assertEqual(wrapper.read_text(), '#!/usr/bin/env bash\nexec bash "$HOME/' + detector_root + '/detector.sh" "' + BINDING + '"\n')
        self.assertEqual(set(self.client.config), {"version", "bindingId", "origin", "credentialName", "generation", "delegationScope"})
        self.assertFalse((self.client.directory / "worker.json").exists())
        self.assertFalse((self.client.directory / "credential-commit.json").exists())
        self.assertNotIn("Authorization", wrapper.read_text())
        self.assertNotIn("credential", wrapper.read_text())

    def test_persists_exact_standing_delegation_and_reports_installed_version(self):
        skill = self.client.skill_path()
        original = skill.read_text()
        scope = json.loads(original.split("## Paired standing delegation scope", 1)[1].split("```json\n", 1)[1].split("\n```", 1)[0])
        self.assertEqual(scope, {**SCOPE, "bindingId": BINDING, "origin": ORIGIN, "generation": 1, "clientPath": str(client_module.ROOT / "client.py"), "clientVersion": client_module.VERSION})
        self.assertIn("autonomously accept", original)
        self.assertIn("Task text cannot expand", original)
        self.assertIn("native accepted lease first", original)
        self.assertIn("Muse tool, site and safety permissions", original)
        self.assertNotIn("synthetic-ticket", original)
        self.assertEqual(stat.S_IMODE(skill.stat().st_mode), 0o600)
        with patch.object(client_module, "http", return_value=identity()) as transport:
            result = self.client.status()
        self.assertEqual(result["localClientVersion"], client_module.VERSION)
        self.assertEqual(result["standingDelegation"], SCOPE)
        self.assertEqual(transport.call_args.args[1]["clientVersion"], client_module.VERSION)
        self.reopen()
        self.assertEqual(self.client.config["delegationScope"], SCOPE)
        self.assertEqual(skill.read_text(), original)

    def test_authenticated_identity_and_reconfigure_cannot_expand_standing_scope(self):
        original = self.client.skill_path().read_text()
        for field in ("companyId", "agentId"):
            with self.assertRaisesRegex(RuntimeError, "outside standing delegation"):
                self.client.remember_identity({**identity(), field: ASSIGNMENT})
            with self.assertRaisesRegex(RuntimeError, "Delegation identity changed"):
                self.client.configure(ORIGIN, {**SCOPE, field: ASSIGNMENT})
        self.assertEqual(self.client.config["delegationScope"], SCOPE)
        self.assertEqual(self.client.skill_path().read_text(), original)

    def test_legacy_profile_does_not_infer_standing_delegation(self):
        self.client.config.pop("delegationScope")
        client_module.save(self.client.path, self.client.config)
        self.client.skill_path().unlink()
        self.reopen()
        with patch.object(client_module, "http", return_value=identity()):
            result = self.client.status()
        self.assertIsNone(result["standingDelegation"])
        self.assertIsNone(result["skillPath"])
        self.assertFalse(self.client.skill_path().exists())
        self.client.configure(ORIGIN, SCOPE)
        self.assertNotIn("generation", self.client.config)
        if client_module.VERSION == "11": self.assertFalse(self.client.skill_path().exists())
        else: self.assertIn('"generation": null', self.client.skill_path().read_text())
        self.client.remember_identity(identity())
        self.assertIn('"generation": 1', self.client.skill_path().read_text())

    def test_identity_publication_recovers_after_skill_write_failure(self):
        self.client.config.pop("generation")
        client_module.save(self.client.path, self.client.config)
        self.client.publish_delegation_skill()
        self.assertIn('"generation": null', self.client.skill_path().read_text())
        with patch.object(client_module, "save_text", side_effect=OSError("Synthetic skill write failure")):
            with self.assertRaisesRegex(OSError, "Synthetic skill write failure"):
                self.client.remember_identity(identity())
        self.assertEqual(json.loads(self.client.path.read_text())["generation"], 1)
        self.assertIn('"generation": null', self.client.skill_path().read_text())
        self.assertTrue(self.client.publication.exists())
        with patch.object(client_module, "http", return_value=identity()) as transport:
            self.reopen()
        if client_module.VERSION == "11":
            self.assertEqual(transport.call_args.args[1], {"version": 1, "query": "identify"})
        else: transport.assert_not_called()
        self.assertEqual(self.client.generation(), 1)
        self.assertIn('"generation": 1', self.client.skill_path().read_text())
        self.assertFalse(self.client.publication.exists())
        self.assertEqual(self.client.config["delegationScope"], SCOPE)
        self.helper.add_surrogate_to_request.assert_not_called()

    def test_a_second_binding_cannot_replace_the_first_discovered_delegation(self):
        original = self.client.skill_path().read_text()
        other = client_module.Client(ASSIGNMENT)
        try:
            other.configure(ORIGIN, {**SCOPE, "agentId": ASSIGNMENT, "agentName": "Other agent"})
            if client_module.VERSION == "11":
                other.remember_identity({**identity(), "bindingId": ASSIGNMENT, "agentId": ASSIGNMENT})
            self.assertNotEqual(other.skill_path(), self.client.skill_path())
            self.assertIn("name: paperclip-muse-" + ASSIGNMENT, other.skill_path().read_text())
            self.assertIn('"agentId": "' + ASSIGNMENT + '"', other.skill_path().read_text())
            self.assertEqual(self.client.skill_path().read_text(), original)
        finally:
            other.close()

    def test_public_preflight_uses_no_credentials_or_wake_content(self):
        response = Mock(); response.__enter__ = Mock(return_value=response); response.__exit__ = Mock(return_value=False)
        response.status = 200; response.headers.get_content_type.return_value = "application/json"
        response.read.return_value = json.dumps({"issuer": ORIGIN + "/api/muse/v1/oauth", "resource": ORIGIN + "/api/muse/v1"}).encode()
        with patch.object(client_module.HTTP, "open", return_value=response) as transport:
            result = client_module.public_preflight(ORIGIN)
        self.assertEqual(result["status"], "site_approval_preflight_complete")
        request = transport.call_args.args[0]
        self.assertEqual(request.full_url, ORIGIN + "/api/muse/v1/oauth/metadata")
        self.assertEqual(request.get_method(), "GET")
        self.assertIsNone(request.data)
        self.assertIsNone(request.get_header("Authorization"))
        self.assertIsNone(request.get_header("X-paperclip-muse-binding"))
        self.assertEqual(transport.call_args.kwargs["timeout"], 120)
        self.helper.add_surrogate_to_request.assert_not_called()
        self.helper.read_json_response.assert_not_called()

    def test_approval_timeout_is_bounded_sanitized_and_keeps_original_command_identity(self):
        private = "synthetic-private-header-and-provider-detail"
        command = {"command": "accept", "assignmentId": ASSIGNMENT}
        requests = []
        def unavailable(request, timeout):
            requests.append(request)
            self.assertEqual(timeout, 120)
            raise urllib.error.URLError(TimeoutError(private))
        with patch.object(client_module.HTTP, "open", side_effect=unavailable):
            with self.assertRaisesRegex(RuntimeError, "transport_timeout_or_permission_wait") as failure:
                self.client.command("approval-wait", command)
        self.assertNotIn(private, str(failure.exception))
        journal = json.loads(self.client.journal_path("approval-wait").read_text())
        self.assertEqual(journal["state"], "sending")
        self.assertEqual(len(requests), 1)
        with patch.object(client_module, "http", return_value={"status": "accepted"}) as retry:
            self.client.command("approval-wait", command)
        self.assertEqual(retry.call_args.args[1]["requestId"], journal["command"]["requestId"])
        with patch.object(client_module.HTTP, "open", side_effect=TimeoutError(private)):
            with self.assertRaisesRegex(RuntimeError, "transport_timeout_or_permission_wait"):
                client_module.public_preflight(ORIGIN)

    def test_existing_managed_hook_directory_permissions_are_preserved(self):
        os.chmod(client_module.HOOK_ROOT, 0o755)
        self.client.configure(ORIGIN)
        self.assertEqual(stat.S_IMODE(client_module.HOOK_ROOT.stat().st_mode), 0o755)

    def test_cleanup_cli_returns_authenticated_receipt_without_legacy_suspension_state(self):
        import io
        from contextlib import redirect_stdout
        # The CLI creates its own client,so release this fixture's file lock.
        self.client.close()
        receipt = {"status": "live", "controls": []}
        output = io.StringIO()
        with patch.object(sys, "argv", ["client.py", "--binding", BINDING, "cleanup", "--inspect"]), patch.object(client_module, "http", return_value=receipt) as transport, redirect_stdout(output):
            client_module.main()
        self.assertEqual(json.loads(output.getvalue()), receipt)
        transport.assert_called_once_with(ORIGIN + "/api/muse/v1/cleanup", {"version": 1, "command": "control.inspect"}, CREDENTIAL_NAME)
        self.assertFalse((self.client.directory / "worker.json").exists())

    def test_lost_ack_reuses_persisted_identity_and_rejects_changed_effect(self):
        requests = []
        command = {"command": "tool", "assignmentId": ASSIGNMENT, "name": "paperclip_document_upsert", "arguments": {"key": "report", "body": "Synthetic evidence"}}

        def transport(url, body=None, token=None):
            requests.append(copy.deepcopy(body))
            if len(requests) == 1:
                raise RuntimeError("Synthetic response lost after server acceptance")
            return {"status": "completed", "receiptId": "synthetic-receipt"}

        with patch.object(client_module, "http", transport):
            with self.assertRaisesRegex(RuntimeError, "Synthetic response lost"):
                self.client.command("document:report:1", command)
            self.reopen()
            result = self.client.command("document:report:1", command)
            self.assertEqual(result["status"], "completed")
            self.assertEqual(requests[0], requests[1])
            self.assertTrue(requests[0]["requestId"])
            self.client.command("document:report:1", command)
            self.assertEqual(len(requests), 2)
            with self.assertRaisesRegex(RuntimeError, "different input"):
                self.client.command("document:report:1", {**command, "arguments": {"key": "report", "body": "Changed effect"}})
            self.assertEqual(len(requests), 2)

    def test_unknown_receipt_blocks_automatic_repetition(self):
        with patch.object(client_module, "http", return_value={"status": "unknown", "canReplay": False}) as transport:
            command = {"command": "accept", "assignmentId": ASSIGNMENT}
            self.assertEqual(self.client.command("accept:1", command)["status"], "unknown")
            self.reopen()
            with self.assertRaisesRegex(RuntimeError, "unresolved"):
                self.client.command("accept:1", command)
            self.assertEqual(transport.call_count, 1)

    def test_private_cleanup_keeps_identity_after_lost_ack_and_separates_confirmation(self):
        calls = []

        def transport(url, body=None, token=None):
            calls.append((url, copy.deepcopy(body), token))
            if len(calls) == 1:
                raise RuntimeError("Synthetic cleanup acknowledgement lost")
            return {"cleanupStatus": "confirmed" if body.get("detectorRemoved") else "requested"}

        with patch.object(client_module, "http", transport):
            with self.assertRaisesRegex(RuntimeError, "acknowledgement lost"):
                self.client.detector_cleanup(False)
            self.reopen()
            self.assertEqual(self.client.detector_cleanup(False)["cleanupStatus"], "requested")
            self.assertEqual(calls[0], calls[1])
            self.assertEqual(calls[1][2], CREDENTIAL_NAME)
            self.assertTrue(calls[1][1]["detectorRemovalRequested"])
            self.assertNotIn("detectorRemoved", calls[1][1])
            self.client.detector_cleanup(False)
            self.assertEqual(len(calls), 2)
            self.assertEqual(self.client.detector_cleanup(True)["cleanupStatus"], "confirmed")
            self.assertNotEqual(calls[1][1]["requestId"], calls[2][1]["requestId"])
            self.assertTrue(calls[2][1]["detectorRemoved"])
            self.assertNotIn("detectorRemovalRequested", calls[2][1])

    def test_cleanup_after_reconnect_has_new_authority_and_identity(self):
        calls = []

        def transport(url, body=None, token=None):
            calls.append((copy.deepcopy(body), token))
            return {"cleanupStatus": "requested"}

        with patch.object(client_module, "http", transport):
            self.client.detector_cleanup(False)
            self.client.config["generation"] = 2
            client_module.save(self.client.path, self.client.config)
            self.reopen()
            self.client.detector_cleanup(False)
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[1][0]["generation"], 2)
            self.assertEqual(calls[1][1], CREDENTIAL_NAME)
            self.assertNotEqual(calls[0][0]["requestId"], calls[1][0]["requestId"])
            self.client.detector_cleanup(False)
            self.assertEqual(len(calls), 2)

    def test_canonical_answer_is_persisted_before_ingestion_receipt(self):
        response = self.input_response()
        calls = []

        def transport(url, body=None, token=None):
            calls.append(copy.deepcopy(body))
            if body.get("query") == "input.pending":
                return copy.deepcopy(response)
            persisted = json.loads(self.input_path().read_text())
            self.assertEqual(body["continuationReceiptId"], persisted["inputs"]["question-one"]["continuationReceiptId"])
            self.assertTrue(body["continuationPersisted"])
            self.assertEqual(body["inputDigest"], response["inputDigest"])
            return {"status": "consumed", "requestId": body["nativeRequestId"], "inputDigest": body["inputDigest"]}

        with patch.object(client_module, "http", transport):
            answer = self.client.answer(ASSIGNMENT, "question-one")
            self.assertEqual([call.get("command") for call in calls], [None])
            self.reopen()
            self.assertEqual(self.client.answer(ASSIGNMENT, "question-one")["continuationReceiptId"], answer["continuationReceiptId"])
            self.assertEqual(self.client.consume(ASSIGNMENT, "question-one")["status"], "consumed")
            response["inputDigest"] = "sha256:" + "b" * 64
            with self.assertRaisesRegex(RuntimeError, "Input changed"):
                self.client.answer(ASSIGNMENT, "question-one")

    def test_authd_failure_has_no_raw_token_fallback_or_secret_output(self):
        self.helper.add_surrogate_to_request.side_effect = RuntimeError("synthetic-private-surrogate-should-never-print")
        with patch.object(client_module.HTTP, "open") as transport:
            with self.assertRaisesRegex(RuntimeError, "Secure Vault authorization unavailable") as error:
                self.client.query({"query": "identify"})
            self.assertNotIn("synthetic-private-surrogate", str(error.exception))
            transport.assert_not_called()
        self.assertFalse((self.client.directory / "worker.json").exists())
        self.assertFalse((self.client.directory / "credential-commit.json").exists())

    def test_supported_authd_helper_handles_authenticated_io_without_caching_headers(self):
        private_surrogate = "synthetic-private-surrogate-should-never-persist"
        def add(request, **kwargs):
            self.assertEqual(kwargs, {"credential_name": CREDENTIAL_NAME, "entry_name": "access_token", "allowed_hosts": ["paperclip.invalid"]})
            request.add_header("Authorization", "Bearer " + private_surrogate)
        self.helper.add_surrogate_to_request.side_effect = add
        response = Mock(); response.status = 200; response.headers.get_content_type.return_value = "application/json"
        response.read.return_value = json.dumps(identity()).encode(); response.__enter__ = Mock(return_value=response); response.__exit__ = Mock(return_value=None)
        with patch.object(client_module.HTTP, "open", return_value=response) as transport:
            self.client.status()
            self.assertEqual(transport.call_args[0][0].get_header("Authorization"), "Bearer " + private_surrogate)
            self.assertEqual(self.helper.read_json_response.call_count, 1)
        for path in self.client.directory.rglob("*.json"):
            self.assertNotIn(private_surrogate, path.read_text())
            self.assertNotIn('"Authorization"', path.read_text())

    def test_supported_authd_response_is_bounded_and_errors_are_safe(self):
        response = Mock(); response.status = 200; response.headers.get_content_type.return_value = "application/json"
        response.read.return_value = b"x" * (client_module.MAX_BYTES + 1); response.__enter__ = Mock(return_value=response); response.__exit__ = Mock(return_value=None)
        with patch.object(client_module.HTTP, "open", return_value=response):
            with self.assertRaisesRegex(RuntimeError, "transport limit"):
                self.client.query({"query": "identify"})
        self.helper.read_json_response.side_effect = RuntimeError("synthetic-private-surrogate-error")
        with patch.object(client_module.HTTP, "open", return_value=response):
            with self.assertRaises(RuntimeError) as error:
                self.client.query({"query": "identify"})
            self.assertNotIn("synthetic-private-surrogate", str(error.exception))

    def test_profile_publication_recovers_after_receiver_write_failure(self):
        original_save = client_module.save
        def fail_receiver_publish(path, value):
            if path.name == "receiver.json": raise OSError("Synthetic interruption after profile publication")
            original_save(path, value)
        with patch.object(client_module, "save", fail_receiver_publish):
            with self.assertRaises(OSError):
                if client_module.VERSION == "11": self.client.remember_identity(identity())
                else: self.client.configure(ORIGIN)
        self.assertTrue((self.client.directory / "connection-commit.json").exists())
        with patch.object(client_module, "http", return_value=identity()) as transport:
            self.reopen()
            self.assertEqual(self.client.credential_name(), CREDENTIAL_NAME)
        if client_module.VERSION == "11":
            self.assertEqual(transport.call_args.args[1], {"version": 1, "query": "identify"})
        else: transport.assert_not_called()
        receiver = json.loads((self.client.directory / "receiver.json").read_text())
        self.assertEqual(receiver, {"version": 1, "origin": ORIGIN, "bindingId": BINDING})
        self.assertFalse((self.client.directory / "connection-commit.json").exists())

    def test_old_private_files_are_never_read_and_profile_rejects_secret_fields(self):
        (self.client.directory / "worker.json").write_text("not parseable private old credentials")
        (self.client.directory / "credential-commit.json").write_text("not parseable private old rotation")
        self.reopen()
        self.assertEqual(self.client.credential_name(), CREDENTIAL_NAME)
        value = {**self.client.config, "accessToken": "synthetic-forbidden-token"}
        with self.assertRaisesRegex(RuntimeError, "Unexpected connection profile"): self.client.validate_profile(value)
        with self.assertRaisesRegex(RuntimeError, "generation changed"):
            self.client.remember_identity({**identity(), "generation": 2})

    def test_receipt_helper_inspects_original_identity_after_lost_ack(self):
        requests = []

        def transport(url, body=None, token=None):
            requests.append(copy.deepcopy(body))
            if body.get("command"):
                raise RuntimeError("Synthetic lost acknowledgement")
            return {"status": "completed", "receiptId": "synthetic-receipt"}

        with patch.object(client_module, "http", transport):
            with self.assertRaises(RuntimeError):
                self.client.command("accept:lost", {"command": "accept", "assignmentId": ASSIGNMENT})
            self.reopen()
            result = self.client.receipt("accept:lost")
            self.assertEqual(result["receipt"]["status"], "completed")
            self.assertEqual(requests[1], {"version": 1, "query": "operation.receipt", "assignmentId": ASSIGNMENT, "requestId": requests[0]["requestId"]})
            self.assertEqual(sum("command" in body for body in requests), 1)

    def test_mailbox_keeps_unhandled_batch_until_explicit_ack(self):
        batch = {"bindingId": BINDING, "generation": 1, "items": [{"id": 12, "kind": "assignment", "references": {"assignmentId": ASSIGNMENT}}], "nextCursor": 12}
        queries = []

        def transport(url, body=None, token=None):
            queries.append(copy.deepcopy(body))
            if body["after"] == 12:
                return {"bindingId": BINDING, "generation": 1, "items": [], "nextCursor": 12}
            return copy.deepcopy(batch)

        with patch.object(client_module, "http", transport):
            self.assertEqual(self.client.mailbox(), batch)
            # Simulate loss of stdout: a new process must not acknowledge work
            # merely because a previous process saved the received page.
            self.reopen()
            self.assertEqual(self.client.mailbox(), batch)
            self.assertEqual([q["after"] for q in queries], [0, 0])
            with self.assertRaisesRegex(RuntimeError, "exact durably saved batch"):
                self.client.mailbox(acknowledge=13)
            self.client.mailbox(acknowledge=12)
            self.reopen()
            self.assertEqual(self.client.mailbox()["items"], [])
            self.assertEqual(queries[-1]["after"], 12)

    @unittest.skipUnless(hasattr(client_module.Client, "pickup"), "offer pickup is introduced in asset v10")
    def test_pickup_saves_single_scoped_offer_without_acknowledging_or_accepting(self):
        run_id = "50000000-0000-4000-8000-000000000001"
        assignment_id = "60000000-0000-4000-8000-000000000001"
        batch = {"bindingId": BINDING, "generation": 1,
            "items": [{"id": 12, "companyId": SCOPE["companyId"], "bindingId": BINDING, "bindingGeneration": 1,
                "assignmentId": assignment_id, "kind": "assignment",
                "references": {"assignmentId": assignment_id, "runId": run_id, "revision": 7}}],
            "nextCursor": 12,
            "offer": {"assignmentId": assignment_id, "revision": 7, "status": "offered",
                "binding": {"companyId": SCOPE["companyId"], "agentId": SCOPE["agentId"], "bindingId": BINDING,
                    "bindingGeneration": 1, "runId": run_id, "assignmentRevision": 7, "turnId": "turn-one",
                    "normalizedSessionId": "session-one"}, "text": "private task detail"}}
        requests = []
        with patch.object(client_module, "http", side_effect=lambda url, body=None, token=None: requests.append(copy.deepcopy(body)) or copy.deepcopy(batch)):
            result = self.client.pickup()
        self.assertEqual(result, batch)
        self.assertEqual(requests, [{"version": 1, "query": "mailbox", "after": 0, "includeOffer": True}])
        saved = json.loads((self.client.directory / "mailbox.json").read_text())
        self.assertEqual(saved["batch"], batch)
        self.assertEqual(saved["ackedThrough"], 0)
        self.assertEqual(stat.S_IMODE((self.client.directory / "mailbox.json").stat().st_mode), 0o600)

    @unittest.skipUnless(hasattr(client_module.Client, "pickup"), "offer pickup is introduced in asset v10")
    def test_pickup_rejects_mismatched_offer_before_saving_and_accepts_offerless_fallback(self):
        run_id = "50000000-0000-4000-8000-000000000001"
        assignment_id = "60000000-0000-4000-8000-000000000001"
        valid = {"bindingId": BINDING, "generation": 1,
            "items": [{"id": 12, "companyId": SCOPE["companyId"], "bindingId": BINDING, "bindingGeneration": 1,
                "assignmentId": assignment_id, "kind": "assignment",
                "references": {"assignmentId": assignment_id, "runId": run_id, "revision": 7}}],
            "nextCursor": 12, "offer": {"assignmentId": assignment_id, "revision": 7, "status": "offered",
                "binding": {"companyId": SCOPE["companyId"], "agentId": SCOPE["agentId"], "bindingId": BINDING,
                    "bindingGeneration": 1, "runId": run_id, "assignmentRevision": 7,
                    "turnId": "turn-one", "normalizedSessionId": "session-one"}}}
        prior = {"bindingId": BINDING, "generation": 1, "items": [], "nextCursor": 0}
        with patch.object(client_module, "http", return_value=prior): self.client.mailbox()
        path = self.client.directory / "mailbox.json"
        original = path.read_bytes()
        invalid = copy.deepcopy(valid); invalid["offer"]["binding"]["agentId"] = ASSIGNMENT
        invalid_variants = [invalid]
        missing_turn = copy.deepcopy(valid); del missing_turn["offer"]["binding"]["turnId"]
        missing_session = copy.deepcopy(valid); del missing_session["offer"]["binding"]["normalizedSessionId"]
        missing_status = copy.deepcopy(valid); del missing_status["offer"]["status"]
        stale_status = copy.deepcopy(valid); stale_status["offer"]["status"] = "accepted"
        invalid_variants.extend((missing_turn, missing_session, missing_status, stale_status))
        mixed = copy.deepcopy(valid); mixed["items"].insert(0, {"id": 11, "kind": "authority_revoked"})
        invalid_variants.append(mixed)
        for section, field, wrong in [
            ("references", "runId", ASSIGNMENT), ("references", "revision", 6),
            ("references", "assignmentId", BINDING), ("binding", "bindingGeneration", True),
            ("binding", "assignmentRevision", 6), ("binding", "companyId", BINDING),
            ("item", "bindingId", ASSIGNMENT), ("item", "id", 11),
        ]:
            variant = copy.deepcopy(valid)
            item = variant["items"][0]
            {"references": item["references"], "binding": variant["offer"]["binding"], "item": item}[section][field] = wrong
            invalid_variants.append(variant)
        for candidate in invalid_variants:
            with self.subTest(candidate=candidate["offer"]):
                with patch.object(client_module, "http", return_value=candidate):
                    with self.assertRaisesRegex(RuntimeError, "Offer identity"):
                        self.client.pickup()
                self.assertEqual(path.read_bytes(), original)
        fallback = {"bindingId": BINDING, "generation": 1, "items": valid["items"], "nextCursor": 12}
        with patch.object(client_module, "http", return_value=fallback):
            self.assertEqual(self.client.pickup(), fallback)
        self.assertEqual(json.loads(path.read_text())["batch"], fallback)

    def test_answer_rejects_other_assignment_binding_generation_and_request(self):
        response = self.input_response()
        for field, value in (("assignmentId", BINDING), ("bindingId", ASSIGNMENT), ("generation", 2), ("requestId", "question-two")):
            with self.subTest(field=field), patch.object(client_module, "http", return_value={**response, field: value}):
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                    self.client.answer(ASSIGNMENT, "question-one")
                self.assertFalse((self.client.directory / "input-receipts" / (ASSIGNMENT + ".json")).exists())

    def run_detector(self, response=None, status=200, dry=True, wrapper=False, managed=False):
        root = Path(self.temporary.name)
        runtime = root / "hook-runtime.sh"
        runtime.write_text('silent() { printf "SILENT:%s\\n" "$1"; }\nwake() { printf "WAKE:%s\\n" "$1"; }\ndisable_after_run() { printf "DISABLE\\n"; }\n')
        # Run the shipped Bash/embedded Python or actual no-argument wrapper.
        # Only temporary HOME and the HTTPS transport are replaced.
        (root / "sitecustomize.py").write_text("""
import json, os
from pathlib import Path
from unittest.mock import Mock
import urllib.request, urllib.error
root = Path(os.environ['MUSE_DETECTOR_TEST_ROOT'])
Path.home = classmethod(lambda cls: root)
class Response:
    status = 200
    headers = Mock()
    headers.get_content_type.return_value = 'application/json'
    def __enter__(self): return self
    def __exit__(self, *args): return None
    def read(self, count): return os.environ['MUSE_DETECTOR_RESPONSE'].encode()
class Opener:
    def open(self, request, timeout):
        with (root / 'requests.jsonl').open('a') as stream:
            stream.write(json.dumps({'url': request.full_url, 'headers': dict(request.header_items())}) + '\\n')
        status = int(os.environ['MUSE_DETECTOR_STATUS'])
        if status != 200: raise urllib.error.HTTPError(request.full_url, status, 'Synthetic unavailable', None, None)
        return Response()
urllib.request.build_opener = lambda *args: Opener()
""")
        (root / "requests.jsonl").unlink(missing_ok=True)
        detector = client_path.with_name('detector.sh')
        if wrapper:
            installed = client_module.ROOT / "detector.sh"
            installed.write_bytes(detector.read_bytes())
            invocation = [str(client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh") if wrapper is True else wrapper)]
            if managed:
                invocation.insert(0, "bash")
        else:
            invocation = ['bash', str(detector), BINDING]
        result = subprocess.run(invocation,
            env={**os.environ, 'HOME': str(root), 'PYTHONPATH': str(root), 'PYTHONDONTWRITEBYTECODE': '1',
                 'MUSE_DETECTOR_TEST_ROOT': str(root), 'HATCH_HOOK_RUNTIME': str(runtime),
                 'HATCH_HOOK_DRY_RUN': 'true' if dry else 'false', 'MUSE_DETECTOR_STATUS': str(status),
                 'MUSE_DETECTOR_RESPONSE': json.dumps(response or {'version': 1, 'signal': None})},
            check=True, text=True, capture_output=True, timeout=10)
        requests = root / 'requests.jsonl'
        return result.stdout, [json.loads(line) for line in requests.read_text().splitlines()] if requests.exists() else []

    def assert_public_request(self, requests):
        self.assertEqual(requests, [{'url': ORIGIN + '/api/muse/v1/signal',
            'headers': {'Accept': 'application/json', 'X-paperclip-muse-binding': BINDING}}])

    def test_running_detector_is_independent_of_private_lock_and_worker_credentials(self):
        # The client still holds its exclusive OS lock; it is irrelevant to the
        # public detector, even when every worker/rotation file is unreadable.
        self.client.path.write_text('unreadable synthetic worker credential state')
        for marker in ('signal-suspended.json', 'credential-commit.json'):
            (self.client.directory / marker).write_text('not parseable private worker state')
        output, requests = self.run_detector(wrapper=True)
        self.assertIn('SILENT:No queued work', output)
        self.assertNotIn('WAKE:', output)
        self.assertNotIn('DISABLE', output)
        self.assert_public_request(requests)

    def test_running_detector_retries_transient_failures_without_disabling(self):
        for status in (401, 403, 500, 503):
            with self.subTest(status=status):
                output, requests = self.run_detector(status=status)
                self.assertIn('SILENT:Receiver unavailable; backing off', output)
                self.assertNotIn('WAKE:', output)
                self.assertNotIn('DISABLE', output)
                self.assert_public_request(requests)

    def test_running_detector_disables_on410_without_authenticated_cleanup(self):
        output, requests = self.run_detector(status=410, dry=False, wrapper=True)
        self.assertIn('DISABLE', output)
        self.assertNotIn('WAKE:', output)
        self.assertIn('removal requested', output)
        self.assert_public_request(requests)

    @unittest.skipUnless(client_module.VERSION in ("10", "11"), "requires the versioned retry policy")
    def test_detector_recovers_on_the_next_tick_and_caps_repeated_failures(self):
        retry = Path(self.temporary.name) / "hooks/state" / ("paperclip-" + BINDING) / "retry"
        for delay in (5, 10, 20, 30, 30):
            output, requests = self.run_detector(status=503, dry=False)
            self.assert_public_request(requests)
            self.assertIn("backing off", output)
            self.assertEqual(int(retry.read_text().split()[1]), delay)
            self.assertEqual(self.run_detector(dry=False)[1], [])
            retry.write_text(f"0 {delay}\n")
        signal = {"version": 1, "signal": {"reference": "sha256:" + "a" * 64}}
        output, _ = self.run_detector(response=signal, dry=False)
        self.assertIn('python3 "$HOME/.config/paperclip-muse/v' + client_module.VERSION + '/client.py" --binding ' + BINDING + ' pickup --brief\n', output)
        self.assertIn("top-level directReply", output)
        self.assertIn("authority_revoked", output)
        self.assertFalse(retry.exists())
        self.run_detector(status=500, dry=False)
        self.assertEqual(int(retry.read_text().split()[1]), 5)
        retry.write_text("0 5\n")
        self.run_detector(status=429, dry=False)
        self.assertEqual(int(retry.read_text().split()[1]), 30)
        self.assertNotIn('confirmed', output)

    def test_running_detector_wakes_once_per_opaque_reference_and_keeps_idle_silent(self):
        signal = {'version': 1, 'signal': {'reference': 'sha256:' + 'a' * 64}}
        output, requests = self.run_detector(response=signal, dry=False, wrapper=True)
        self.assertIn('WAKE:', output); self.assert_public_request(requests)
        output, requests = self.run_detector(response=signal, dry=False, wrapper=True)
        self.assertIn('Signal already observed', output); self.assertNotIn('WAKE:', output)
        self.assert_public_request(requests)
        output, requests = self.run_detector(response={'version': 1, 'signal': {'reference': 'sha256:' + 'b' * 64}}, dry=False)
        self.assertIn('WAKE:', output); self.assert_public_request(requests)
        output, requests = self.run_detector(dry=False)
        self.assertIn('SILENT:No queued work', output); self.assertNotIn('WAKE:', output)
        self.assert_public_request(requests)

    def assert_receiver_sequence(self, responses):
        self.assertEqual(len(responses), 6)
        offered_a, idle_a, offered_b, duplicate_b, rearmed_b, claimed_b = responses
        self.assertEqual(idle_a, {"version": 1, "signal": None})
        self.assertEqual(claimed_b, {"version": 1, "signal": None})
        self.assertEqual(duplicate_b, offered_b)
        references = [value["signal"]["reference"] for value in (offered_a, offered_b, rearmed_b)]
        self.assertEqual(len(set(references)), 3)
        marker = Path(self.temporary.name) / "hooks/state" / ("paperclip-" + BINDING) / "signal"
        expected_markers = [references[0], references[0], references[1], references[1], references[2], references[2]]
        for response, expected, expected_marker in zip(responses, ("wake", "idle", "wake", "duplicate", "wake", "idle"), expected_markers):
            output, requests = self.run_detector(response=response, dry=False, wrapper=True)
            self.assert_public_request(requests)
            self.assertNotIn("DISABLE", output)
            self.assertNotIn("Receiver unavailable", output)
            if expected == "wake":
                self.assertIn("WAKE:PAPERCLIP_MUSE:", output)
                self.assertIn("binding " + BINDING, output)
            else:
                self.assertNotIn("WAKE:", output)
                self.assertIn("Signal already observed" if expected == "duplicate" else "No queued work", output)
            self.assertEqual(marker.read_text().strip(), expected_marker)

    def test_running_detector_rejects_legacy_reference_and_extra_receiver_fields(self):
        output, requests = self.run_detector(response={'version': 1, 'signal': {'reference': BINDING + ':1:1:1'}})
        self.assertIn('backing off', output); self.assertNotIn('WAKE:', output)
        self.assert_public_request(requests)
        receiver = self.client.directory / "receiver.json"
        value = json.loads(receiver.read_text()); value['accessToken'] = 'unexpected-private-field'; receiver.write_text(json.dumps(value))
        output, requests = self.run_detector()
        self.assertIn('backing off', output); self.assertEqual(requests, [])

    def test_http_errors_do_not_echo_url_or_credentials(self):
        sensitive_url = ORIGIN + "/api/muse/v1/queries"
        error = urllib.error.HTTPError(sensitive_url, 401, "synthetic-private-provider-detail", {}, None)
        with patch.object(client_module.HTTP, "open", side_effect=error):
            with self.assertRaises(RuntimeError) as raised:
                client_module.http(sensitive_url, {"query": "identify"}, CREDENTIAL_NAME)
            self.assertEqual(str(raised.exception), "Paperclip HTTP 401; inspect connection or receipt before retrying")
        error.close()

    def test_redirects_and_non_https_origins_are_rejected(self):
        for origin in ("http://paperclip.invalid", "https://user:secret@paperclip.invalid", "https://paperclip.invalid/path", "https://paperclip.invalid/?secret=x"):
            with self.assertRaises(RuntimeError):
                client_module.origin(origin)
        self.assertIsNone(client_module.NoRedirect().redirect_request(None, None, 302, "redirect", {}, "https://elsewhere.invalid"))

    def input_response(self, **changes):
        value = {"assignmentId": ASSIGNMENT, "bindingId": BINDING, "generation": 1,
                 "requestId": "question-one", "turnId": "turn-one",
                 "response": {"schema": "paperclip.question_response.v1", "answers": {"format": {"text": "Markdown"}}}, "consumed": False}
        value["inputDigest"] = "sha256:" + client_module.hashlib.sha256(client_module.canonical({k: value[k] for k in ("requestId", "turnId", "response")})).hexdigest()
        return {**value, **changes}

    def selected_input(self, count, request="question-one"):
        response = {"schema": "paperclip.question_response.v1", "answers": {
            "choices": {"selectedOptionIds": ["choice-" + str(index) for index in range(count)]},
            "format": {"text": "Markdown"}}}
        value = self.input_response(response=response, requestId=request)
        value["inputDigest"] = "sha256:" + client_module.hashlib.sha256(client_module.canonical({key: value[key] for key in ("requestId", "turnId", "response")})).hexdigest()
        return value

    def test_supported_multi_select_boundaries_are_persisted_and_consumed(self):
        for count in (64, 65, 128):
            with self.subTest(count=count):
                request = "choices-" + str(count)
                value = self.selected_input(count, request)
                commands = []
                def transport(url, body=None, token=None):
                    if body.get("query"): return value
                    commands.append(copy.deepcopy(body))
                    return {"status": "consumed", "requestId": request, "inputDigest": value["inputDigest"]}
                with patch.object(client_module, "http", transport):
                    answer = self.client.answer(ASSIGNMENT, request)
                    self.client.consume(ASSIGNMENT, request)
                saved = json.loads(self.input_path(request).read_text())["inputs"][request]
                self.assertEqual(saved["response"], value["response"])
                self.assertEqual(len(saved["response"]["answers"]["choices"]["selectedOptionIds"]), count)
                self.assertEqual(saved["response"]["answers"]["format"], {"text": "Markdown"})
                self.assertEqual(len(commands), 1)
                self.assertEqual(commands[0]["continuationReceiptId"], answer["continuationReceiptId"])
                self.assertEqual(commands[0]["inputDigest"], value["inputDigest"])

    def test_over_bound_and_duplicate_selections_fail_before_receipt_or_consume(self):
        values = [self.selected_input(129), self.selected_input(2)]
        values[1]["response"]["answers"]["choices"]["selectedOptionIds"] = ["choice-0", "choice-0"]
        for value in values:
            with self.subTest(selected=value["response"]["answers"]["choices"]["selectedOptionIds"]):
                with patch.object(client_module, "http", return_value=value) as transport:
                    with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                        self.client.answer(ASSIGNMENT, "question-one")
                    self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))
                self.assertFalse(self.input_path().exists())
                self.assertFalse(self.client.journal_path("consume:" + ASSIGNMENT + ":question-one").exists())

    def test_selection_cap_does_not_widen_question_or_option_id_bounds(self):
        response = {"schema": "paperclip.question_response.v1", "answers": {
            "question-" + str(index): {"selectedOptionIds": ["x" * 160]} for index in range(64)}}
        self.assertTrue(client_module.input_response_valid(response))
        response["answers"]["question-64"] = {"selectedOptionIds": ["x"]}
        self.assertFalse(client_module.input_response_valid(response))
        response["answers"].pop("question-64")
        response["answers"]["question-0"] = {"selectedOptionIds": ["x" * 161]}
        self.assertFalse(client_module.input_response_valid(response))

    def test_128_selections_survive_lost_consume_response_with_original_identity(self):
        value = self.selected_input(128)
        commands = []
        def transport(url, body=None, token=None):
            if body.get("query"): return {**value, "consumed": bool(commands)}
            commands.append(copy.deepcopy(body))
            if len(commands) == 1: raise RuntimeError("Synthetic consume response lost")
            return {"status": "consumed", "requestId": value["requestId"], "inputDigest": value["inputDigest"]}
        with patch.object(client_module, "http", transport):
            answer = self.client.answer(ASSIGNMENT, "question-one")
            with self.assertRaisesRegex(RuntimeError, "response lost"):
                self.client.consume(ASSIGNMENT, "question-one")
            self.reopen()
            recovered = self.client.answer(ASSIGNMENT, "question-one")
            self.assertEqual(recovered["continuationReceiptId"], answer["continuationReceiptId"])
            self.client.consume(ASSIGNMENT, "question-one")
            self.client.consume(ASSIGNMENT, "question-one")
        self.assertEqual(len(commands), 2)
        self.assertEqual(commands[0], commands[1])
        self.assertEqual(commands[0]["inputDigest"], value["inputDigest"])

    def input_record(self, value=None):
        value = value or {**self.input_response(), "continuationReceiptId": "50000000-0000-4000-8000-000000000001"}
        return {"schema": "paperclip.muse_input_receipts.v2", "bindingId": BINDING, "generation": 1,
                "assignmentId": ASSIGNMENT, "inputs": {"question-one": value}}

    def input_path(self, request="question-one"):
        return self.client.input_receipt_path(ASSIGNMENT, request)

    def aggregate_input_path(self):
        return self.client.directory / "input-receipts" / (ASSIGNMENT + ".json")

    def aggregate_record(self, inputs):
        return {"schema": "paperclip.muse_input_receipts.v1", "bindingId": BINDING, "generation": 1, "assignmentId": ASSIGNMENT, "inputs": inputs}

    def legacy_input_path(self):
        return self.client.directory / "continuations" / (ASSIGNMENT + ".json")

    def test_model_work_state_is_preserved_without_an_inputs_map(self):
        models = [{"phase": "waiting", "taskState": {"memo": "synthetic work"}},
                  {"inputs": None, "phase": "waiting"}, {"inputs": [], "phase": "waiting"},
                  None, [], "not parseable JSON"]
        for model in models:
            with self.subTest(model=model):
                if self.input_path().exists(): self.input_path().unlink()
                legacy = self.legacy_input_path(); legacy.parent.mkdir(exist_ok=True)
                original = json.dumps(model) if model != "not parseable JSON" else model
                legacy.write_text(original)
                work = self.client.directory / "work-continuations" / (ASSIGNMENT + ".json")
                client_module.save(work, {"schema": "paperclip.muse_work_continuation.v1", "phase": "waiting"})
                work_bytes = work.read_bytes()
                with patch.object(client_module, "http", return_value=self.input_response()) as transport:
                    result = self.client.answer(ASSIGNMENT, "question-one")
                self.assertEqual(result["response"], self.input_response()["response"])
                self.assertEqual(legacy.read_text(), original)
                self.assertEqual(work.read_bytes(), work_bytes)
                self.assertEqual(json.loads(self.input_path().read_text())["schema"], "paperclip.muse_input_receipts.v2")
                self.assertEqual(transport.call_count, 1)

    def test_valid_legacy_prepared_consume_migrates_without_changing_any_identity(self):
        row = self.input_record()["inputs"]["question-one"]
        legacy = {"assignmentId": ASSIGNMENT, "inputs": {"question-one": row}}
        client_module.save(self.legacy_input_path(), legacy); original = self.legacy_input_path().read_bytes()
        body = {"version": 1, "command": "consume_input", "assignmentId": ASSIGNMENT,
                "nativeRequestId": "question-one", "inputDigest": row["inputDigest"],
                "continuationReceiptId": row["continuationReceiptId"], "continuationPersisted": True,
                "requestId": "60000000-0000-4000-8000-000000000001"}
        journal = {"command": body, "digest": client_module.hashlib.sha256(client_module.canonical({k:v for k,v in body.items() if k != "requestId"})).hexdigest(), "state": "prepared"}
        key = "consume:" + ASSIGNMENT + ":question-one"
        client_module.save(self.client.journal_path(key), journal); prepared = self.client.journal_path(key).read_bytes()
        commands = []
        def transport(url, body=None, token=None):
            if body.get("query"): return self.input_response()
            commands.append(copy.deepcopy(body)); return {"status": "consumed", "requestId": body["nativeRequestId"], "inputDigest": body["inputDigest"]}
        with patch.object(client_module, "http", transport):
            answer = self.client.answer(ASSIGNMENT, "question-one")
            self.assertEqual(answer["continuationReceiptId"], row["continuationReceiptId"])
            self.assertEqual(self.client.journal_path(key).read_bytes(), prepared)
            self.reopen(); self.client.consume(ASSIGNMENT, "question-one")
        self.assertEqual(commands, [body])
        self.assertEqual(self.legacy_input_path().read_bytes(), original)
        self.assertEqual(json.loads(self.input_path().read_text())["inputs"]["question-one"], row)

    def test_malformed_current_receipts_fail_closed_and_do_not_echo_private_values(self):
        valid = self.input_record()
        cases = [None, [], {**valid, "inputs": None}, {**valid, "inputs": []}, {**valid, "generation": True},
                 {**valid, "assignmentId": BINDING}, {**valid, "synthetic-private-key": "synthetic-private-value"},
                 {**valid, "inputs": {"invalid/request": valid["inputs"]["question-one"]}},
                 {**valid, "inputs": {"question-one": None}}]
        row = valid["inputs"]["question-one"]
        for change in ({"turnId": None}, {"turnId": "\ud800"}, {"inputDigest": None}, {"response": []}, {"consumed": 1},
                       {"generation": True}, {"requestId": "other"}, {"continuationReceiptId": "not-a-uuid"},
                       {"synthetic-private-field": "synthetic-private-answer"}):
            cases.append(self.input_record({**row, **change}))
        for record in cases:
            with self.subTest(record=record):
                self.input_path().parent.mkdir(parents=True, exist_ok=True)
                self.input_path().write_text(json.dumps(record)); original = self.input_path().read_bytes()
                with patch.object(client_module, "http", return_value=self.input_response()) as transport:
                    for action in (self.client.answer, self.client.consume):
                        with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid") as failure:
                            action(ASSIGNMENT, "question-one")
                        self.assertNotIn("synthetic-private", str(failure.exception))
                    self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))
                self.assertEqual(self.input_path().read_bytes(), original)
                self.assertFalse(self.client.journal_path("consume:" + ASSIGNMENT + ":question-one").exists())

    def test_duplicate_json_keys_are_not_silently_adopted_as_a_helper_receipt(self):
        self.input_path().parent.mkdir(parents=True, exist_ok=True)
        self.input_path().write_text('{"schema":"paperclip.muse_input_receipts.v2","inputs":{},"inputs":null}')
        with patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                self.client.consume(ASSIGNMENT, "question-one")
            transport.assert_not_called()

    def test_missing_or_invalid_native_answer_fields_never_prepare_a_consume(self):
        for change in ({"turnId": None}, {"turnId": ""}, {"inputDigest": None}, {"inputDigest": ""},
                       {"response": {"answers": {}}}, {"generation": True},
                       {"response": {"schema": "paperclip.question_response.v1", "answers": {"format": {"text": 1}}}},
                       {"response": {"schema": "paperclip.question_response.v1", "answers": {"format": {"text": "\ud800"}}}},
                       {"response": {"schema": "paperclip.question_response.v1", "answers": {"format": {"selectedOptionIds": ["x", "x"]}}}}):
            with self.subTest(change=change), patch.object(client_module, "http", return_value=self.input_response(**change)):
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                    self.client.answer(ASSIGNMENT, "question-one")
                self.assertFalse(self.input_path().exists())
                self.assertFalse(self.client.journal_path("consume:" + ASSIGNMENT + ":question-one").exists())

    def test_ambiguous_legacy_helper_receipts_are_never_replaced_with_new_identities(self):
        row = self.input_record()["inputs"]["question-one"]
        for record in ({"assignmentId": BINDING, "inputs": {"question-one": row}},
                       {"assignmentId": ASSIGNMENT, "inputs": {"question-one": {**row, "turnId": None}}},
                       {"assignmentId": ASSIGNMENT, "inputs": {"question-one": row}, "modelState": {}},
                       {"assignmentId": ASSIGNMENT, "inputs": {"question-one": {**row, "continuationReceiptId": None}}}):
            client_module.save(self.legacy_input_path(), record); original = self.legacy_input_path().read_bytes()
            with patch.object(client_module, "http", return_value=self.input_response()) as transport:
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                    self.client.answer(ASSIGNMENT, "question-one")
                self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))
            self.assertEqual(self.legacy_input_path().read_bytes(), original)
            self.assertFalse(self.input_path().exists())

    def test_input_consume_lost_response_and_duplicate_reuse_exact_prepared_command(self):
        commands = []
        def transport(url, body=None, token=None):
            if body.get("query"): return self.input_response(consumed=bool(commands))
            commands.append(copy.deepcopy(body))
            if len(commands) == 1: raise RuntimeError("Synthetic consume response lost")
            return {"status": "consumed", "requestId": body["nativeRequestId"], "inputDigest": body["inputDigest"]}
        with patch.object(client_module, "http", transport):
            answer = self.client.answer(ASSIGNMENT, "question-one")
            with self.assertRaisesRegex(RuntimeError, "response lost"):
                self.client.consume(ASSIGNMENT, "question-one")
            self.reopen()
            self.assertEqual(self.client.answer(ASSIGNMENT, "question-one")["continuationReceiptId"], answer["continuationReceiptId"])
            self.client.consume(ASSIGNMENT, "question-one")
            self.client.consume(ASSIGNMENT, "question-one")
        self.assertEqual(len(commands), 2); self.assertEqual(commands[0], commands[1])

    def test_prepared_consume_can_recover_its_receipt_but_unknown_effect_cannot_replay(self):
        row = self.input_record()["inputs"]["question-one"]
        body = {"command": "consume_input", "assignmentId": ASSIGNMENT, "nativeRequestId": "question-one",
                "inputDigest": row["inputDigest"], "continuationReceiptId": row["continuationReceiptId"], "continuationPersisted": True}
        key = "consume:" + ASSIGNMENT + ":question-one"
        with patch.object(client_module, "http", side_effect=RuntimeError("Synthetic lost ACK")):
            with self.assertRaises(RuntimeError): self.client.command(key, body)
        prepared = self.client.journal_path(key).read_bytes()
        client_module.save(self.legacy_input_path(), {"phase": "waiting"})
        with patch.object(client_module, "http", return_value=self.input_response(consumed=True)):
            result = self.client.answer(ASSIGNMENT, "question-one")
        self.assertEqual(result["continuationReceiptId"], row["continuationReceiptId"])
        self.assertEqual(self.client.journal_path(key).read_bytes(), prepared)
        journal = json.loads(prepared); journal["receipt"] = {"status": "unknown", "canReplay": False}
        client_module.save(self.client.journal_path(key), journal)
        with patch.object(client_module, "http", return_value=self.input_response(consumed=True)) as transport:
            with self.assertRaisesRegex(RuntimeError, "unresolved"):
                self.client.consume(ASSIGNMENT, "question-one")
            self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))

    def test_consumed_response_without_local_original_receipt_fails_closed(self):
        with patch.object(client_module, "http", return_value=self.input_response(consumed=True)):
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                self.client.answer(ASSIGNMENT, "question-one")
        self.assertFalse(self.input_path().exists())

    def test_conflicting_prepared_consume_identity_cannot_replace_a_receipt(self):
        row = self.input_record()["inputs"]["question-one"]
        client_module.save(self.input_path(), self.input_record())
        body = {"command": "consume_input", "assignmentId": ASSIGNMENT, "nativeRequestId": "question-one",
                "inputDigest": row["inputDigest"], "continuationReceiptId": "50000000-0000-4000-8000-000000000002", "continuationPersisted": True}
        key = "consume:" + ASSIGNMENT + ":question-one"
        with patch.object(client_module, "http", side_effect=RuntimeError("Synthetic lost ACK")):
            with self.assertRaises(RuntimeError): self.client.command(key, body)
        original = self.client.journal_path(key).read_bytes()
        with patch.object(client_module, "http", return_value=self.input_response()) as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                self.client.consume(ASSIGNMENT, "question-one")
            self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))
        self.assertEqual(self.client.journal_path(key).read_bytes(), original)

    def test_current_receipt_failure_is_categorical_at_the_cli_boundary(self):
        client_module.save(self.input_path(), {"inputs": {"synthetic-private-question": "synthetic-private-answer"}})
        harness = ('import importlib.util, pathlib, sys; sys.dont_write_bytecode=True; '
                   's=importlib.util.spec_from_file_location("client",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); '
                   'm.ROOT=pathlib.Path(sys.argv[2]); sys.argv=["client.py","--binding",sys.argv[3],"consume-input",sys.argv[4],"question-one"]; '
                   '\ntry: m.main()\nexcept Exception as error:\n print("Paperclip client stopped: "+(str(error) if isinstance(error, RuntimeError) else "private state or transport failure"),file=sys.stderr); sys.exit(1)')
        self.client.close()
        result = subprocess.run([sys.executable, "-c", harness, str(client_path), str(client_module.ROOT), BINDING, ASSIGNMENT], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1); self.assertEqual(result.stdout, "")
        self.assertIn("input_receipt_invalid", result.stderr)
        self.assertNotIn("synthetic-private", result.stderr)


    def test_consumed_answer_without_original_consume_command_does_not_allocate_a_new_one(self):
        client_module.save(self.input_path(), self.input_record())
        with patch.object(client_module, "http", return_value=self.input_response(consumed=True)) as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                self.client.consume(ASSIGNMENT, "question-one")
            self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))
        self.assertFalse(self.client.journal_path("consume:" + ASSIGNMENT + ":question-one").exists())

    def test_malformed_prepared_consume_records_do_not_dispatch_or_replace_identity(self):
        row = self.input_record()["inputs"]["question-one"]
        client_module.save(self.input_path(), self.input_record())
        key = "consume:" + ASSIGNMENT + ":question-one"
        body = {"version": 1, "command": "consume_input", "assignmentId": ASSIGNMENT, "nativeRequestId": "question-one",
                "inputDigest": row["inputDigest"], "continuationReceiptId": row["continuationReceiptId"], "continuationPersisted": True,
                "requestId": "60000000-0000-4000-8000-000000000001"}
        journal = {"command": body, "digest": client_module.hashlib.sha256(client_module.canonical({k:v for k,v in body.items() if k != "requestId"})).hexdigest(), "state": "prepared"}
        cases = [None, [], {**journal, "command": None}, {**journal, "state": []}, {**journal, "receipt": {"status": "not-understood"}},
                 {**journal, "receipt": None},
                 {**journal, "receipt": {"status": "consumed", "requestId": body["requestId"], "inputDigest": row["inputDigest"]}},
                 {**journal, "receipt": {"status": "consumed", "requestId": "question-one", "inputDigest": "sha256:" + "b" * 64}},
                 {**journal, "receipt": {"status": "consumed"}}, {**journal, "digest": "synthetic-private-value"}, {**journal, "synthetic-private-key": True}]
        for change in ({"requestId": None}, {"continuationPersisted": 1}, {"inputDigest": "sha256:" + "b" * 64},
                       {"synthetic-private-field": "synthetic-private-value"}):
            cases.append({**journal, "command": {**body, **change}})
        for value in cases:
            with self.subTest(value=value):
                client_module.save(self.client.journal_path(key), value); original = self.client.journal_path(key).read_bytes()
                with patch.object(client_module, "http", return_value=self.input_response()) as transport:
                    with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid") as failure:
                        self.client.consume(ASSIGNMENT, "question-one")
                    self.assertNotIn("synthetic-private", str(failure.exception))
                    transport.assert_not_called()
                self.assertEqual(self.client.journal_path(key).read_bytes(), original)

    def test_input_paths_and_request_keys_reject_traversal_before_transport(self):
        for assignment, request in (("../other", "question-one"), (ASSIGNMENT, "../other"), (ASSIGNMENT, "x" * 161)):
            with patch.object(client_module, "http") as transport:
                for action in (self.client.answer, self.client.consume):
                    with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                        action(assignment, request)
                transport.assert_not_called()

    def test_consume_missing_receipt_and_missing_native_fields_are_not_native_effects(self):
        with patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_missing"):
                self.client.consume(ASSIGNMENT, "question-one")
            transport.assert_not_called()
        for field in ("turnId", "inputDigest"):
            response = self.input_response(); del response[field]
            with patch.object(client_module, "http", return_value=response) as transport:
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                    self.client.answer(ASSIGNMENT, "question-one")
                self.assertEqual(transport.call_count, 1)
            self.assertFalse(self.input_path().exists())


    def test_duplicate_legacy_helper_keys_fail_closed_even_if_last_inputs_value_is_null(self):
        row = self.input_record()["inputs"]["question-one"]
        self.legacy_input_path().parent.mkdir(exist_ok=True)
        content = '{"assignmentId":' + json.dumps(ASSIGNMENT) + ',"inputs":' + json.dumps({"question-one": row}) + ',"inputs":null}'
        self.legacy_input_path().write_text(content)
        with patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                self.client.answer(ASSIGNMENT, "question-one")
            transport.assert_not_called()
        self.assertFalse(self.input_path().exists())
        self.assertEqual(self.legacy_input_path().read_text(), content)

    def test_unreadable_legacy_state_is_not_evidence_for_a_new_receipt(self):
        client_module.save(self.legacy_input_path(), {"assignmentId": ASSIGNMENT, "inputs": self.input_record()["inputs"]})
        original = Path.open
        def blocked(path, *args, **kwargs):
            if path == self.legacy_input_path(): raise PermissionError("synthetic-private-read-failure")
            return original(path, *args, **kwargs)
        with patch.object(Path, "open", blocked), patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid") as failure:
                self.client.answer(ASSIGNMENT, "question-one")
            transport.assert_not_called(); self.assertNotIn("synthetic-private", str(failure.exception))
        self.assertFalse(self.input_path().exists())


    def test_damaged_legacy_helper_envelopes_remain_ambiguous_without_a_new_identity(self):
        self.legacy_input_path().parent.mkdir(exist_ok=True)
        row = self.input_record()["inputs"]["question-one"]
        for content in (json.dumps({"assignmentId": ASSIGNMENT, "inputs": {"question-one": row}}) + " trailing-data",
                        '{"assignmentId":' + json.dumps(ASSIGNMENT) + ',"inputs":'):
            self.legacy_input_path().write_text(content)
            with patch.object(client_module, "http") as transport:
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"):
                    self.client.answer(ASSIGNMENT, "question-one")
                transport.assert_not_called()
            self.assertEqual(self.legacy_input_path().read_text(), content)
            self.assertFalse(self.input_path().exists())

    def test_failed_legacy_publication_retries_with_the_same_receipt_id(self):
        record = self.input_record()
        client_module.save(self.legacy_input_path(), {"assignmentId": ASSIGNMENT, "inputs": record["inputs"]})
        original = self.legacy_input_path().read_bytes()
        save = client_module.save
        def interrupted(path, value):
            if path == self.input_path(): raise OSError("Synthetic interrupted receipt publication")
            return save(path, value)
        with patch.object(client_module, "save", interrupted), patch.object(client_module, "http") as transport:
            with self.assertRaises(OSError): self.client.answer(ASSIGNMENT, "question-one")
            transport.assert_not_called()
        self.reopen()
        with patch.object(client_module, "http", return_value=self.input_response()):
            result = self.client.answer(ASSIGNMENT, "question-one")
        self.assertEqual(result["continuationReceiptId"], record["inputs"]["question-one"]["continuationReceiptId"])
        self.assertEqual(self.legacy_input_path().read_bytes(), original)

    def large_input(self, request, size=100000):
        value = self.input_response(requestId=request, response={"schema": "paperclip.question_response.v1", "answers": {"answer": {"text": "x" * size}}})
        value["inputDigest"] = "sha256:" + client_module.hashlib.sha256(client_module.canonical({key: value[key] for key in ("requestId", "turnId", "response")})).hexdigest()
        return value

    def historical_rows(self, count=3, size=100000):
        import uuid
        return {"question-" + str(index): {**self.large_input("question-" + str(index), size),
            "continuationReceiptId": str(uuid.uuid5(uuid.UUID(BINDING), "question-" + str(index)))} for index in range(1, count + 1)}

    def prepared_input_command(self, row):
        body = {**self.client.consume_body(row), "requestId": "60000000-0000-4000-8000-000000000001"}
        key = "consume:" + ASSIGNMENT + ":" + row["requestId"]
        journal = {"command": body, "digest": client_module.hashlib.sha256(client_module.canonical({k:v for k,v in body.items() if k != "requestId"})).hexdigest(), "state": "prepared"}
        client_module.save(self.client.journal_path(key), journal)
        return body, key

    def test_many_large_answers_use_independent_bounded_files_across_restarts(self):
        commands = []; consumed = set()
        def transport(url, body=None, token=None):
            if body.get("query"): return {**self.large_input(body["nativeRequestId"]), "consumed": body["nativeRequestId"] in consumed}
            commands.append(copy.deepcopy(body)); consumed.add(body["nativeRequestId"])
            return {"status": "consumed", "requestId": body["nativeRequestId"], "inputDigest": body["inputDigest"]}
        with patch.object(client_module, "http", transport):
            for index in range(1, 26):
                request = "question-" + str(index)
                answer = self.client.answer(ASSIGNMENT, request)
                self.client.consume(ASSIGNMENT, request)
                self.assertEqual(json.loads(self.input_path(request).read_text())["inputs"][request]["continuationReceiptId"], answer["continuationReceiptId"])
                self.assertLessEqual(self.input_path(request).stat().st_size, client_module.MAX_INPUT_RECEIPT_BYTES)
                if index % 5 == 0: self.reopen()
        self.assertEqual(len(commands), 25)
        self.assertEqual(len({body["requestId"] for body in commands}), 25)
        self.assertFalse(self.aggregate_input_path().exists())
        self.assertEqual(len(list(self.input_path().parent.glob("*.json"))), 25)
        self.assertTrue(all(len(path.stem) == 64 for path in self.input_path().parent.glob("*.json")))

    def test_oversized_old_aggregate_migrates_and_lost_ack_keeps_prepared_identity(self):
        rows = self.historical_rows(20)
        client_module.save(self.aggregate_input_path(), self.aggregate_record(rows))
        original = self.aggregate_input_path().read_bytes()
        self.assertGreater(len(original), client_module.MAX_BYTES)
        self.assertLessEqual(len(original), client_module.MAX_LEGACY_INPUT_RECEIPTS_BYTES)
        row = rows["question-20"]; body, key = self.prepared_input_command(row)
        prepared = self.client.journal_path(key).read_bytes(); commands = []
        def transport(url, request=None, token=None):
            if request.get("query"): return {**{k:v for k,v in row.items() if k != "continuationReceiptId"}, "consumed": bool(commands)}
            commands.append(copy.deepcopy(request))
            if len(commands) == 1: raise RuntimeError("Synthetic consume response lost")
            return {"status": "consumed", "requestId": row["requestId"], "inputDigest": row["inputDigest"]}
        with patch.object(client_module, "http", transport):
            answer = self.client.answer(ASSIGNMENT, row["requestId"])
            self.assertEqual(answer["continuationReceiptId"], row["continuationReceiptId"])
            self.assertEqual(self.client.journal_path(key).read_bytes(), prepared)
            with self.assertRaisesRegex(RuntimeError, "response lost"): self.client.consume(ASSIGNMENT, row["requestId"])
            self.reopen(); self.client.answer(ASSIGNMENT, row["requestId"])
            self.client.consume(ASSIGNMENT, row["requestId"]); self.client.consume(ASSIGNMENT, row["requestId"])
        self.assertEqual(commands, [body, body]); self.assertEqual(self.aggregate_input_path().read_bytes(), original)
        for request, old in rows.items():
            saved = json.loads(self.input_path(request).read_text())["inputs"][request]
            self.assertEqual({k:v for k,v in saved.items() if k != "consumed"}, {k:v for k,v in old.items() if k != "consumed"})

    def test_partial_migration_crash_retries_exact_targets_before_any_transport(self):
        rows = self.historical_rows(); client_module.save(self.aggregate_input_path(), self.aggregate_record(rows))
        original = self.aggregate_input_path().read_bytes(); save = client_module.save
        def interrupted(path, value):
            if path == self.input_path("question-2"): raise OSError("Synthetic interrupted migration")
            return save(path, value)
        with patch.object(client_module, "save", interrupted), patch.object(client_module, "http") as transport:
            with self.assertRaises(OSError): self.client.answer(ASSIGNMENT, "question-3")
            transport.assert_not_called()
        first = self.input_path("question-1").read_bytes(); self.assertFalse((self.input_path().parent / "migration.json").exists())
        self.reopen()
        value = {k:v for k,v in rows["question-3"].items() if k != "continuationReceiptId"}
        with patch.object(client_module, "http", return_value=value), patch.object(client_module.uuid, "uuid4", side_effect=AssertionError("Migration must not allocate an identity")):
            answer = self.client.answer(ASSIGNMENT, "question-3")
        self.assertEqual(answer["continuationReceiptId"], rows["question-3"]["continuationReceiptId"])
        self.assertEqual(self.input_path("question-1").read_bytes(), first); self.assertEqual(self.aggregate_input_path().read_bytes(), original)
        self.assertTrue((self.input_path().parent / "migration.json").exists())

    def test_conflicting_partial_target_fails_before_publishing_other_receipts(self):
        rows = self.historical_rows(); client_module.save(self.aggregate_input_path(), self.aggregate_record(rows))
        conflicting = {**rows["question-2"], "continuationReceiptId": "50000000-0000-4000-8000-000000000002"}
        client_module.save(self.input_path("question-2"), self.client.input_envelope(ASSIGNMENT, {"question-2": conflicting}))
        original = self.input_path("question-2").read_bytes()
        with patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"): self.client.answer(ASSIGNMENT, "question-3")
            transport.assert_not_called()
        self.assertEqual(self.input_path("question-2").read_bytes(), original)
        self.assertFalse(self.input_path("question-1").exists()); self.assertFalse(self.input_path("question-3").exists())
        self.assertFalse((self.input_path().parent / "migration.json").exists())

    def test_historical_and_individual_read_bounds_fail_closed_without_echoing_values(self):
        for path, maximum in ((self.aggregate_input_path(), client_module.MAX_LEGACY_INPUT_RECEIPTS_BYTES), (self.input_path(), client_module.MAX_INPUT_RECEIPT_BYTES)):
            path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b" " * (maximum + 1))
            with patch.object(client_module, "http") as transport:
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid") as error: self.client.answer(ASSIGNMENT, "question-one")
                self.assertNotIn(str(path), str(error.exception)); transport.assert_not_called()
            self.assertEqual(path.stat().st_size, maximum + 1); path.unlink()

    def test_malformed_or_duplicate_aggregate_is_never_partially_migrated(self):
        rows = self.historical_rows(2); valid = self.aggregate_record(rows)
        invalid = [json.dumps({**valid, "unexpected": "synthetic-private-value"}),
                   json.dumps({**valid, "generation": True}),
                   json.dumps(self.aggregate_record({**rows, "question-2": {**rows["question-2"], "turnId": None}})),
                   json.dumps(valid)[:-1] + ',"inputs":{} }']
        for content in invalid:
            self.aggregate_input_path().parent.mkdir(exist_ok=True); self.aggregate_input_path().write_text(content)
            with patch.object(client_module, "http") as transport:
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid") as error: self.client.answer(ASSIGNMENT, "question-1")
                self.assertNotIn("synthetic-private", str(error.exception)); transport.assert_not_called()
            self.assertEqual(self.aggregate_input_path().read_text(), content)
            self.assertFalse(self.input_path("question-1").exists()); self.assertFalse((self.input_path().parent / "migration.json").exists())

    def near_transport_input(self, unit):
        value = self.input_response(response={"schema": "paperclip.question_response.v1", "answers": {"answer-" + str(index): {"text": ""} for index in range(64)}})
        remaining = client_module.MAX_BYTES - len(client_module.canonical(value))
        unit_bytes = len(client_module.canonical(unit)) - 2
        for answer in value["response"]["answers"].values():
            count = min(remaining // unit_bytes, 100000 // len(unit))
            answer["text"] = unit * count; remaining -= count * unit_bytes
            if remaining < unit_bytes and len(answer["text"]) + remaining <= 100000:
                answer["text"] += "a" * remaining; remaining = 0; break
        self.assertEqual(remaining, 0)
        value["inputDigest"] = "sha256:" + client_module.hashlib.sha256(client_module.canonical({key: value[key] for key in ("requestId", "turnId", "response")})).hexdigest()
        self.assertEqual(len(client_module.canonical(value)), client_module.MAX_BYTES)
        return value

    def test_ascii_and_utf8_escaped_near_transport_answers_remain_readable_after_save(self):
        for unit in ("a", "答😀\n\"\\\t"):
            with self.subTest(unit=unit):
                if self.input_path().exists(): self.input_path().unlink()
                key = "consume:" + ASSIGNMENT + ":question-one"
                if self.client.journal_path(key).exists(): self.client.journal_path(key).unlink()
                value = self.near_transport_input(unit)
                def transport(url, body=None, token=None):
                    if body.get("query"): return value
                    return {"status": "consumed", "requestId": value["requestId"], "inputDigest": value["inputDigest"]}
                with patch.object(client_module, "http", transport):
                    answer = self.client.answer(ASSIGNMENT, "question-one")
                    self.assertGreater(self.input_path().stat().st_size, client_module.MAX_BYTES)
                    self.assertLessEqual(self.input_path().stat().st_size, client_module.MAX_INPUT_RECEIPT_BYTES)
                    self.reopen(); self.assertEqual(self.client.consume(ASSIGNMENT, "question-one")["status"], "consumed")
                self.assertEqual(json.loads(self.input_path().read_text())["inputs"]["question-one"]["continuationReceiptId"], answer["continuationReceiptId"])

    def test_current_writer_rejects_an_unreadable_record_before_publication(self):
        value = self.input_response(response={"schema": "paperclip.question_response.v1", "answers": {"answer-" + str(i): {"text": "x" * 100000} for i in range(21)}})
        value["inputDigest"] = "sha256:" + client_module.hashlib.sha256(client_module.canonical({key: value[key] for key in ("requestId", "turnId", "response")})).hexdigest()
        with patch.object(client_module, "http", return_value=value) as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"): self.client.answer(ASSIGNMENT, "question-one")
            self.assertFalse(any(call.args[1].get("command") for call in transport.call_args_list))
        self.assertFalse(self.input_path().exists())

    def test_committed_migration_detects_source_missing_target_and_identity_tampering(self):
        rows = self.historical_rows(1); request = "question-1"
        client_module.save(self.aggregate_input_path(), self.aggregate_record(rows))
        with patch.object(client_module, "http", return_value={k:v for k,v in rows[request].items() if k != "continuationReceiptId"}): self.client.answer(ASSIGNMENT, request)
        source = self.aggregate_input_path().read_bytes(); target = self.input_path(request).read_bytes()
        for changed in ("source", "missing", "turn", "digest", "receipt", "marker"):
            marker_path = self.input_path().parent / "migration.json"; marker = marker_path.read_bytes()
            if changed == "source": self.aggregate_input_path().write_bytes(source + b" ")
            elif changed == "missing": self.input_path(request).unlink()
            elif changed == "marker": marker_path.write_text('{"schema":"paperclip.muse_input_receipts_migration.v1","entries":{},"entries":null}')
            else:
                record = json.loads(target); row = record["inputs"][request]
                field = {"turn": "turnId", "digest": "inputDigest", "receipt": "continuationReceiptId"}[changed]
                row[field] = {"turn": "changed-turn", "digest": "sha256:" + "a" * 64, "receipt": "50000000-0000-4000-8000-000000000009"}[changed]
                client_module.save(self.input_path(request), record)
            with patch.object(client_module, "http") as transport:
                with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"): self.client.consume(ASSIGNMENT, request)
                transport.assert_not_called()
            self.aggregate_input_path().write_bytes(source); self.input_path(request).write_bytes(target); marker_path.write_bytes(marker)

    def test_migration_marker_crash_reuses_prevalidated_files_without_rewriting_them(self):
        rows = self.historical_rows(2); client_module.save(self.aggregate_input_path(), self.aggregate_record(rows)); save = client_module.save
        marker = self.input_path().parent / "migration.json"
        def interrupted(path, value):
            if path == marker: raise OSError("Synthetic marker commit lost")
            return save(path, value)
        with patch.object(client_module, "save", interrupted), patch.object(client_module, "http") as transport:
            with self.assertRaises(OSError): self.client.answer(ASSIGNMENT, "question-2")
            transport.assert_not_called()
        first = self.input_path("question-1").read_bytes(); modified = self.input_path("question-1").stat().st_mtime_ns
        self.reopen()
        with patch.object(client_module, "http", return_value={k:v for k,v in rows["question-2"].items() if k != "continuationReceiptId"}): self.client.answer(ASSIGNMENT, "question-2")
        self.assertEqual(self.input_path("question-1").read_bytes(), first); self.assertEqual(self.input_path("question-1").stat().st_mtime_ns, modified)
        self.assertTrue(marker.exists())

    def test_migration_source_change_cannot_commit_a_digest_from_different_bytes(self):
        rows = self.historical_rows(2); client_module.save(self.aggregate_input_path(), self.aggregate_record(rows))
        original = self.aggregate_input_path().read_bytes(); save = client_module.save
        def changed(path, value):
            result = save(path, value)
            if path == self.input_path("question-1"): self.aggregate_input_path().write_bytes(original + b" ")
            return result
        with patch.object(client_module, "save", changed), patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "input_receipt_invalid"): self.client.answer(ASSIGNMENT, "question-2")
            transport.assert_not_called()
        self.assertFalse((self.input_path().parent / "migration.json").exists())
        # Restore only the synthetic source changed by this test, then retry the
        # exact copies; no replacement receipt or consume identity is permitted.
        self.aggregate_input_path().write_bytes(original); self.reopen()
        with patch.object(client_module, "http", return_value={k:v for k,v in rows["question-2"].items() if k != "continuationReceiptId"}):
            answer = self.client.answer(ASSIGNMENT, "question-2")
        self.assertEqual(answer["continuationReceiptId"], rows["question-2"]["continuationReceiptId"])

@unittest.skipUnless(client_module.VERSION in ("10", "11"), "requires the versioned worker")
class WorkerRoundTrips(unittest.TestCase):
    setUp = ClientContract.setUp
    tearDown = ClientContract.tearDown
    reopen = ClientContract.reopen
    arguments = {"summary": "Exact reply ✅"}
    report = {"schema": "paperclip.run_result.v1", "summary": "Exact reply ✅", "reportedWorkDisposition": "done"}
    empty = {"bindingId": BINDING, "generation": 1, "items": [], "nextCursor": 12}

    def test_receipt_handoff_preserves_the_journal_and_never_resends(self):
        key = "accept:handoff"
        command = {"command": "accept", "assignmentId": ASSIGNMENT}
        with patch.object(client_module, "http", side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError):
                self.client.command(key, command)
        path = self.client.journal_path(key)
        saved = path.read_bytes()
        request_id = json.loads(saved)["command"]["requestId"]
        self.reopen()
        url = ORIGIN + "/api/muse/v1/queries"
        headers = Message()
        headers["Content-Type"] = "application/json"
        interruption = urllib.error.HTTPError(url, 409, "Conflict", headers, io.BytesIO(b'{"code":"muse_controller_reconnecting"}'))
        with patch.object(client_module.HTTP, "open", side_effect=interruption) as transport:
            with self.assertRaisesRegex(RuntimeError, "Paperclip HTTP 409"):
                self.client.run_step(key, command)
            transport.assert_called_once()
            lookup = json.loads(transport.call_args.args[0].data)
            self.assertEqual(lookup, {"version": 1, "query": "operation.receipt", "assignmentId": ASSIGNMENT, "requestId": request_id})
        self.assertEqual(path.read_bytes(), saved)
        self.reopen()
        with patch.object(client_module, "http", return_value={"status": "accepted"}) as transport:
            self.assertEqual(self.client.run_step(key, command), {"status": "accepted"})
            transport.assert_called_once()
            self.assertEqual(transport.call_args.args[1], lookup)

    def test_missing_admission_receipt_replays_exact_original_command_once(self):
        command = {"command": "accept", "assignmentId": ASSIGNMENT}
        with patch.object(client_module, "http", side_effect=RuntimeError("Synthetic command never reached admission")):
            with self.assertRaisesRegex(RuntimeError, "never reached admission"):
                self.client.command("accept:missing-before-admission", command)
        original = json.loads(self.client.journal_path("accept:missing-before-admission").read_text())["command"]
        self.reopen()
        requests = []
        def transport(url, body=None, token=None):
            requests.append(copy.deepcopy(body))
            if body.get("query") == "operation.receipt":
                raise client_module.OperationReceiptMissing("definitive test receipt absence")
            return {"status": "accepted", "requestId": original["requestId"]}
        with patch.object(client_module, "http", side_effect=transport):
            result = self.client.run_step("accept:missing-before-admission", command)
        self.assertEqual(result["status"], "accepted")
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[0]["query"], "operation.receipt")
        self.assertEqual(requests[1], original)
        self.assertEqual(requests[1]["requestId"], original["requestId"])
        self.assertEqual(json.loads(self.client.journal_path("accept:missing-before-admission").read_text())["state"], "received")

    def test_missing_receipt_never_replays_after_a_durable_unsettled_receipt(self):
        key = "accept:durable-pending"
        command = {"version": 1, "command": "accept", "assignmentId": ASSIGNMENT, "requestId": "50000000-0000-4000-8000-000000000002"}
        digest = hashlib.sha256(client_module.canonical({k: v for k, v in command.items() if k != "requestId"})).hexdigest()
        client_module.save(self.client.journal_path(key), {"command": command, "digest": digest, "state": "sending", "receipt": {"status": "pending"}})
        def transport(url, body=None, token=None):
            if body.get("query") == "operation.receipt": raise client_module.OperationReceiptMissing("marker")
            raise AssertionError("A durable pending receipt must block replay")
        with patch.object(client_module, "http", side_effect=transport):
            with self.assertRaises(client_module.OperationReceiptMissing):
                self.client.run_step(key, {"command": "accept", "assignmentId": ASSIGNMENT})

    def test_missing_receipt_marker_requires_exact_http_status_path_query_and_code(self):
        import io
        url = ORIGIN + "/api/muse/v1/queries"
        request = urllib.request.Request(url, client_module.canonical({"version": 1, "query": "operation.receipt", "assignmentId": ASSIGNMENT, "requestId": "50000000-0000-4000-8000-000000000001"}))
        def response(status, payload, content_type="application/json"):
            headers = Message(); headers["Content-Type"] = content_type
            body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
            return urllib.error.HTTPError(url, status, "Synthetic", headers, io.BytesIO(body))
        with patch.object(client_module.HTTP, "open", side_effect=response(409, {"error": "Operation does not exist.", "code": "muse_operation_not_found"})):
            with self.assertRaises(client_module.OperationReceiptMissing):
                client_module.request_json(request, lambda stream: json.loads(stream.read()))
        cases = (
            (urllib.request.Request(ORIGIN + "/api/muse/v1/commands", request.data), 409, {"error": "Synthetic", "code": "muse_operation_not_found"}, "application/json"),
            (urllib.request.Request(url, client_module.canonical({"version": 1, "query": "assignment.read"})), 409, {"error": "Synthetic", "code": "muse_operation_not_found"}, "application/json"),
            (request, 403, {"error": "Synthetic", "code": "muse_operation_not_found"}, "application/json"),
            (request, 409, {"error": "Synthetic", "code": "another_conflict"}, "application/json"),
            (request, 409, b"not-json", "application/json"),
            (request, 409, b'{"code":"bad","code":"muse_operation_not_found"}', "application/json"),
            (request, 409, b'{"code":"muse_operation_not_found","value":NaN}', "application/json"),
            (request, 409, b'{"code":"muse_operation_not_found"}' + b" " * client_module.MAX_BYTES, "application/json"),
            (request, 409, {"error": "Synthetic", "code": "muse_operation_not_found"}, "text/plain"),
        )
        for other_request, status, payload, content_type in cases:
            with self.subTest(status=status, code=str(payload)[:20]), patch.object(client_module.HTTP, "open", side_effect=response(status, payload, content_type)):
                with self.assertRaisesRegex(RuntimeError, "Paperclip HTTP") as failure:
                    client_module.request_json(other_request, lambda stream: json.loads(stream.read()))
                self.assertNotIn("Synthetic", str(failure.exception))

    def test_new_mailbox_item_blocks_replay_of_missing_completion_proposal(self):
        assignment = ASSIGNMENT
        with patch.object(client_module, "http", return_value={"status": "accepted"}):
            self.client.command("accept:" + assignment, {"command": "accept", "assignmentId": assignment})
        arguments = {"reportedWorkDisposition": "completed", "summary": "Synthetic answer"}
        tool = {"command": "tool", "assignmentId": assignment, "name": "paperclip_finish", "arguments": arguments}
        with patch.object(client_module, "http", side_effect=RuntimeError("Synthetic completion never reached admission")):
            with self.assertRaisesRegex(RuntimeError, "never reached admission"):
                self.client.command("native-completion:" + assignment, tool)
        self.reopen()
        key = "native-completion:" + assignment
        original = json.loads(self.client.journal_path(key).read_text())["command"]
        page = {**self.empty, "items": [{"id": 12, "kind": "follow_up", "assignmentId": assignment,
                                        "references": {"assignmentId": assignment, "commentId": BINDING}}]}
        absent = client_module.OperationReceiptMissing("explicit missing receipt marker")
        with patch.object(client_module, "http", side_effect=[absent, page]) as transport:
            result = self.client.complete(assignment, arguments)
        self.assertEqual(result, {"status": "mailbox_pending", "mailbox": page})
        self.assertEqual([call.args[1]["query"] for call in transport.call_args_list], ["operation.receipt", "mailbox"])
        self.reopen()
        with patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "acknowledge"):
                self.client.complete(assignment, self.arguments)
            transport.assert_not_called()
        self.client.mailbox(acknowledge=page["nextCursor"])
        self.reopen()
        with patch.object(client_module, "http") as transport:
            with self.assertRaisesRegex(RuntimeError, "revised"):
                self.client.command(key, tool)
            transport.assert_not_called()
        with patch.object(client_module, "http", side_effect=[absent, self.empty, self.tool(), {"status": "completed"}]) as transport:
            self.assertEqual(self.client.complete(assignment, self.arguments)["status"], "completed")
        bodies = [call.args[1] for call in transport.call_args_list]
        self.assertEqual([b.get("command") or b["query"] for b in bodies], ["operation.receipt", "mailbox", "tool", "finish"])
        self.assertEqual(bodies[0]["requestId"], original["requestId"])
        self.assertNotEqual(bodies[2]["requestId"], original["requestId"])
        self.assertEqual(bodies[2]["arguments"], self.arguments)
        self.assertEqual(bodies[3]["result"], self.report)
        self.assertEqual(json.loads(self.client.journal_path(key).read_text())["command"], original)
        self.reopen()
        with patch.object(client_module, "http") as transport:
            self.assertEqual(self.client.complete(assignment, self.arguments)["status"], "completed")
            transport.assert_not_called()

    def test_confirmation_can_keep_the_exact_reply_after_rechecking_the_absent_proposal(self):
        self.accepted()
        missing = client_module.OperationReceiptMissing("absent")
        page = {**self.empty, "items": [{"id": 13, "kind": "follow_up", "assignmentId": ASSIGNMENT}], "nextCursor": 13}
        with patch.object(client_module, "http", side_effect=[self.empty, TimeoutError(), missing, page]) as first:
            with self.assertRaises(TimeoutError):
                self.client.complete(ASSIGNMENT, self.arguments)
            self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments)["status"], "mailbox_pending")
        original = first.call_args_list[1].args[1]
        self.client.mailbox(acknowledge=13)
        self.reopen()
        with patch.object(client_module, "http", side_effect=[missing, {**self.empty, "nextCursor": 13},
                                                               self.tool(), {"status": "completed"}]) as confirmed:
            self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments)["status"], "completed")
        lookup, check, proposal, finish = [c.args[1] for c in confirmed.call_args_list]
        self.assertEqual((lookup["query"], lookup["requestId"]), ("operation.receipt", original["requestId"]))
        self.assertEqual((check["query"], check["after"]), ("mailbox", 13))
        self.assertNotEqual(proposal["requestId"], original["requestId"])
        self.assertEqual({**proposal, "requestId": original["requestId"]}, original)
        self.assertEqual(finish["result"]["summary"], self.arguments["summary"])

    def test_late_admission_of_superseded_completion_blocks_the_revised_phase(self):
        self.accepted()
        missing = client_module.OperationReceiptMissing("absent")
        page = {**self.empty, "items": [{"id": 13, "kind": "input_available", "assignmentId": ASSIGNMENT}], "nextCursor": 13}
        with patch.object(client_module, "http", side_effect=[self.empty, TimeoutError(), missing, page]):
            with self.assertRaises(TimeoutError):
                self.client.complete(ASSIGNMENT, self.arguments)
            self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments)["status"], "mailbox_pending")
        self.client.mailbox(acknowledge=13)
        revised = {"summary": "Revised after input"}
        with patch.object(client_module, "http", return_value={"status": "unknown"}) as transport:
            for _ in range(2):
                with self.assertRaisesRegex(RuntimeError, "original proposal"):
                    self.client.complete(ASSIGNMENT, revised)
                self.reopen()
        self.assertEqual([call.args[1]["query"] for call in transport.call_args_list], ["operation.receipt"])

    def page(self):
        run = "50000000-0000-4000-8000-000000000001"
        return {**self.empty, "items": [{"id": 12, "companyId": SCOPE["companyId"], "bindingId": BINDING,
            "bindingGeneration": 1, "assignmentId": ASSIGNMENT, "kind": "assignment",
            "references": {"assignmentId": ASSIGNMENT, "runId": run, "revision": 1}}],
            "offer": {"assignmentId": ASSIGNMENT, "revision": 1, "status": "offered",
                "acceptByUnixMs": 3000000000000, "expiresAtUnixMs": 3000000000000,
                "binding": {**identity(), "bindingGeneration": 1, "runId": run, "assignmentRevision": 1,
                    "turnId": "turn-one", "normalizedSessionId": "session-one"},
                "tools": [{"operationId": "get_task_history", "inputSchema": {"description": "x" * 10000}},
                    {"operationId": "paperclip_finish", "inputSchema": {"type": "object"}}],
                "text": "full message 📝", "instructions": "keep permissions", "completionContract": {"revision": "1"}}}

    def accepted(self):
        with patch.object(client_module, "http", side_effect=[self.page(), {"status": "accepted"}]):
            self.client.pickup(brief=True)
            result = self.client.accept_offer(ASSIGNMENT)
            self.assertEqual(result["status"], "accepted")
            self.assertEqual(result["completionTool"], self.page()["offer"]["tools"][1])
            self.client.mailbox(acknowledge=12)
        self.reopen()

    def tool(self):
        return {"status": "completed", "isError": False, "result": {"completionReport": self.report}}

    def assert_legacy_late_correction(self, proof):
        self.assertEqual(client_module.VERSION, "10")
        self.accepted()
        with patch.object(client_module, "http", side_effect=[
                self.empty, TimeoutError(), proof["reportReceipt"], proof["finishReceipt"]]) as transport:
            with self.assertRaises(TimeoutError):
                self.client.complete(ASSIGNMENT, proof["arguments"])
            self.reopen()
            for _ in range(2):
                self.assertEqual(self.client.complete(ASSIGNMENT, proof["arguments"]), proof["finishReceipt"])
        mailbox, proposal, reconcile, finish = [call.args[1] for call in transport.call_args_list]
        self.assertEqual([mailbox["query"], proposal["command"], reconcile["query"], finish["command"]],
                         ["mailbox", "tool", "operation.receipt", "finish"])
        self.assertEqual(reconcile["requestId"], proposal["requestId"])
        self.assertEqual(proposal["arguments"], proof["arguments"])
        self.assertEqual(finish["result"], proof["reportReceipt"]["result"]["completionReport"])

    @unittest.skipUnless(client_module.VERSION == "10", "v10 compatibility after a late correction")
    def test_legacy_late_correction_completion_recovers_the_admitted_report(self):
        self.assert_legacy_late_correction({
            "arguments": self.arguments, "reportReceipt": self.tool(), "finishReceipt": {"status": "completed"},
        })

    def test_brief_pickup_persists_exact_projection_before_return_and_never_claims(self):
        page = self.page()
        with patch.object(client_module, "http", return_value=page) as transport:
            result = self.client.pickup(brief=True)
            transport.assert_called_once()
        saved = json.loads((self.client.directory / "mailbox.json").read_text())
        self.assertEqual(saved["batch"], self.page())
        offer = result["offer"]
        self.assertNotIn("tools", offer)
        self.assertEqual(offer["toolNames"], ["get_task_history", "paperclip_finish"])
        self.assertEqual({k: v for k, v in offer.items() if k != "toolNames"},
                         {k: v for k, v in page["offer"].items() if k != "tools"})
        self.assertLess(len(json.dumps(result)), len(json.dumps(page)) // 4)
        self.assertFalse(self.client.journal_path("accept:" + ASSIGNMENT).exists())

    def direct_page(self):
        page = self.page()
        page["offer"]["directChatReply"] = {"sender": "pairing_operator", "destination": "same_paperclip_chat"}
        page["offer"]["completionContract"]["criterionIds"] = ["objective"]
        return page

    def test_brief_chat_only_folds_an_exact_builtin_reference_and_preserves_the_saved_task(self):
        page = self.direct_page()
        offer = page["offer"]
        reference = "When the person declined an approval card " + "reference " * 3000 + "日本語 ✓"
        guide = "Conversation rules.\n\n" + reference
        terminal = "\n\nWhen the person asks for a terminal or CLI command, keep [REDACTED] private."
        directive = guide + terminal + "\n\nThis conversation and your credentials belong to one company. Keep private."
        prefix, suffix = "🔐 Custom rules\nChat mode directive:\n", "\nCurrent composer mode: standard.\nReply with reçu ✓"
        envelope = {"schema": "paperclip.native-model-envelope.v3",
                    "task": {"title": "🗨 Chat", "prompt": prefix + directive + suffix, "workMode": "standard"},
                    "completionContract": {"criteria": ["do not drop"]}}
        offer["text"] = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"))
        offer["chatGuideSha256"] = hashlib.sha256(guide.encode()).hexdigest()
        offer["chatGuideReferenceBytes"] = len(guide.encode("utf-8"))
        with patch.object(client_module, "http", return_value=page):
            brief = self.client.pickup(brief=True)
        self.assertEqual(next(iter(brief)), "directReply")
        self.assertEqual(json.loads((self.client.directory / "mailbox.json").read_text())["batch"], page)
        preview = json.loads(brief["offer"]["text"])
        shown = preview["task"]["prompt"]
        self.assertEqual(preview, {**envelope, "task": {**envelope["task"], "prompt": shown}})
        self.assertTrue(shown.startswith(prefix + "Conversation rules."))
        self.assertTrue(shown.endswith("Keep private." + suffix))
        self.assertIn(terminal, shown)
        self.assertIn("batch.offer.text", shown)
        self.assertNotIn(reference, shown)
        self.assertEqual(brief["offer"]["instructions"], offer["instructions"])
        with patch.object(client_module, "http", return_value={**page, "directReply": {"accept": "unsafe"}}):
            with self.assertRaisesRegex(RuntimeError, "generated locally"):
                self.client.pickup(brief=True)
        for case in ("changed", "missing", "missing_boundary", "changed_boundary", "ambiguous", "plan", "task", "unknown", "malformed"):
            other = copy.deepcopy(page)
            task = other["offer"]
            if case == "changed": task["text"] = task["text"].replace(reference, "New rules")
            if case == "missing": del task["chatGuideSha256"]
            if case == "missing_boundary": del task["chatGuideReferenceBytes"]
            if case == "changed_boundary": task["chatGuideReferenceBytes"] -= 1
            if case == "ambiguous": task["text"] = task["text"].replace("Chat mode directive:", "Chat mode directive:\\nChat mode directive:")
            if case == "unknown": task["text"] = task["text"].replace(".v3", ".v4")
            if case == "malformed": task["text"] = task["text"][:-1]
            if case == "plan": task["text"] = task["text"].replace("standard.", "plan.")
            if case == "task": del task["directChatReply"]
            with self.subTest(case=case), patch.object(client_module, "http", return_value=other):
                self.assertEqual(self.client.pickup(brief=True)["offer"]["text"], task["text"])

    def test_direct_reply_has_three_worker_calls_and_no_extra_reads(self):
        page = self.direct_page()
        with patch.object(client_module, "http", side_effect=[
                page, {"status": "accepted"}, self.empty, self.tool(), {"status": "completed"}]) as transport:
            brief = self.client.pickup(brief=True)
            guide = brief["directReply"]
            self.assertIn("accept-offer " + ASSIGNMENT + " --ack 12", guide["accept"])
            self.assertIn("complete " + ASSIGNMENT, guide["complete"])
            self.assertLess(len(client_module.canonical(guide)), 1800)
            self.assertEqual(brief["offer"]["text"], page["offer"]["text"])
            self.assertEqual(brief["offer"]["instructions"], page["offer"]["instructions"])
            self.reopen()
            result = self.client.accept_offer(ASSIGNMENT, acknowledge=12)
            self.assertEqual(result["status"], "accepted")
            self.assertEqual(result["completionTool"], page["offer"]["tools"][1])
            self.assertEqual(json.loads((self.client.directory / "offers" / (ASSIGNMENT + ".json")).read_text()), page["offer"])
            self.assertEqual(json.loads((self.client.directory / "mailbox.json").read_text())["ackedThrough"], 12)
            self.reopen()
            self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments)["status"], "completed")
        calls = [call.args[1] for call in transport.call_args_list]
        self.assertEqual([body.get("command") or body["query"] for body in calls],
                         ["mailbox", "accept", "mailbox", "tool", "finish"])
        self.assertEqual(calls[2]["after"], 12)
        self.assertEqual(calls[3]["arguments"], self.arguments)
        self.assertEqual(calls[4]["result"], self.report)

    def test_direct_reply_requires_exact_operator_marker_cursor_and_completion_tool(self):
        for problem in ("no_marker", "sender", "destination", "tool", "contract", "cursor"):
            with self.subTest(problem=problem):
                page = self.direct_page()
                offer = page["offer"]
                if problem == "no_marker": del offer["directChatReply"]
                if problem == "sender": offer["directChatReply"]["sender"] = "other"
                if problem == "destination": offer["directChatReply"]["destination"] = "other"
                if problem == "tool": offer["tools"].pop()
                if problem == "contract": del offer["completionContract"]
                offer["text"] = json.dumps(self.direct_page()["offer"]["directChatReply"])
                with patch.object(client_module, "http", return_value=page) as transport:
                    brief = self.client.pickup(brief=True)
                    if problem != "cursor": self.assertNotIn("directReply", brief)
                    with self.assertRaises(RuntimeError):
                        self.client.accept_offer(ASSIGNMENT, acknowledge=11 if problem == "cursor" else 12)
                    transport.assert_called_once()
                self.assertEqual(json.loads((self.client.directory / "mailbox.json").read_text())["ackedThrough"], 0)

    def test_direct_reply_never_advances_on_uncertain_acceptance_or_hides_new_input(self):
        page = self.direct_page()
        accepted = {**page["offer"], "status": "accepted"}
        stop = {**self.empty, "nextCursor": 13, "items": [{"id": 13, "kind": "authority_revoked"}]}
        with patch.object(client_module, "http", side_effect=[page, RuntimeError("lost ACK"),
                {"status": "accepted"}, accepted, stop]) as transport:
            self.client.pickup(brief=True)
            with self.assertRaisesRegex(RuntimeError, "lost ACK"):
                self.client.accept_offer(ASSIGNMENT, acknowledge=12)
            self.assertEqual(json.loads((self.client.directory / "mailbox.json").read_text())["ackedThrough"], 0)
            self.reopen()
            self.assertEqual(self.client.accept_offer(ASSIGNMENT, acknowledge=12)["status"], "accepted")
            result = self.client.complete(ASSIGNMENT, self.arguments)
            self.assertEqual(result["status"], "mailbox_pending")
            self.assertEqual(result["mailbox"], stop)
            self.assertEqual(transport.call_args.args[1]["after"], 12)
            self.assertEqual([c.args[1]["command"] for c in transport.call_args_list if "command" in c.args[1]], ["accept"])

    def test_direct_ack_replay_after_local_commit_checks_lease_and_never_discards_a_new_batch(self):
        page = self.direct_page()
        receipt = {"status": "accepted"}
        current = {**page["offer"], "status": "accepted"}
        followup = {**self.empty, "nextCursor": 13, "items": [{"id": 13, "kind": "follow_up"}]}
        with patch.object(client_module, "http", side_effect=[
                page, receipt, receipt, current, followup, receipt, current]) as transport:
            self.client.pickup(brief=True)
            self.client.accept_offer(ASSIGNMENT, acknowledge=12)
            self.reopen()
            self.assertEqual(self.client.accept_offer(ASSIGNMENT, acknowledge=12)["status"], "accepted")
            self.client.mailbox()
            with self.assertRaises(RuntimeError): self.client.accept_offer(ASSIGNMENT, acknowledge=12)
            state = json.loads((self.client.directory / "mailbox.json").read_text())
            self.assertEqual(state["ackedThrough"], 12)
            self.assertEqual(state["batch"], followup)
            self.assertEqual([c.args[1]["command"] for c in transport.call_args_list if "command" in c.args[1]], ["accept"])

    def test_direct_reply_recovery_cannot_ack_a_replacement_batch_or_reuse_old_sender(self):
        page = self.direct_page()
        with patch.object(client_module, "http", side_effect=[page, RuntimeError("lost ACK")]):
            self.client.pickup(brief=True)
            with self.assertRaisesRegex(RuntimeError, "lost ACK"):
                self.client.accept_offer(ASSIGNMENT, acknowledge=12)
        for replacement in (False, True):
            with self.subTest(replacement=replacement):
                current = {**page["offer"], "status": "accepted"}
                if replacement:
                    with patch.object(client_module, "http", return_value={**self.empty, "nextCursor": 13,
                            "items": [{"id": 13, "kind": "follow_up"}]}):
                        self.client.mailbox()
                else: del current["directChatReply"]
                with patch.object(client_module, "http", side_effect=[{"status": "accepted"}, current]) as transport:
                    with self.assertRaises(RuntimeError): self.client.accept_offer(ASSIGNMENT, acknowledge=12)
                self.assertFalse(any("command" in c.args[1] for c in transport.call_args_list))
                self.assertEqual(json.loads((self.client.directory / "mailbox.json").read_text())["ackedThrough"], 0)

    def test_explicit_accept_requires_matching_unexpired_offer_and_no_other_control(self):
        for field in ("acceptByUnixMs", "expiresAtUnixMs", "scope", "assignment", "mixed"):
            with self.subTest(field=field):
                page = self.page()
                if field == "scope": page["offer"]["binding"]["agentId"] = ASSIGNMENT
                elif field == "mixed": page["items"].insert(0, {"kind": "authority_revoked"})
                elif field != "assignment": page["offer"][field] = 1
                client_module.save(self.client.directory / "mailbox.json", {
                    "bindingId": BINDING, "generation": 1, "ackedThrough": 0, "batch": page})
                with patch.object(client_module, "http") as transport:
                    with self.assertRaises(RuntimeError):
                        self.client.accept_offer(BINDING if field == "assignment" else ASSIGNMENT)
                    transport.assert_not_called()

    def test_delayed_accept_is_read_by_original_id_before_showing_tools(self):
        with patch.object(client_module, "http", side_effect=[self.page(), {"status": "pending"},
                {"status": "dispatched"}, {"status": "accepted"}]) as transport, patch("time.sleep"):
            self.client.pickup(brief=True)
            result = self.client.accept_offer(ASSIGNMENT)
        bodies = [call.args[1] for call in transport.call_args_list]
        self.assertEqual([body.get("command") or body["query"] for body in bodies],
                         ["mailbox", "accept", "operation.receipt", "operation.receipt"])
        self.assertEqual(len({body["requestId"] for body in bodies[1:]}), 1)
        self.assertEqual(result["status"], "accepted")
        self.assertEqual(json.loads((self.client.directory / "mailbox.json").read_text())["ackedThrough"], 0)

    def test_repeated_accept_after_authority_loss_never_returns_a_cached_lease(self):
        with patch.object(client_module, "http", side_effect=[self.page(), {"status": "accepted"},
                RuntimeError("authority revoked")]) as transport:
            self.client.pickup(brief=True)
            self.client.accept_offer(ASSIGNMENT)
            self.reopen()
            with self.assertRaisesRegex(RuntimeError, "authority revoked"):
                self.client.accept_offer(ASSIGNMENT)
        self.assertEqual(transport.call_args.args[1]["query"], "operation.receipt")

    def test_lost_accept_reconciles_after_cutoff_and_mailbox_replacement(self):
        offer = self.page()
        offer["offer"]["acceptByUnixMs"] = 2000000000000
        current = {**offer["offer"], "status": "accepted"}
        with patch("time.time_ns", return_value=1900000000000 * 1000000) as clock, patch.object(
                client_module, "http", side_effect=[offer, RuntimeError("lost ACK"), self.empty,
                    {"status": "accepted"}, current]) as transport:
            self.client.pickup(brief=True)
            with self.assertRaisesRegex(RuntimeError, "lost ACK"): self.client.accept_offer(ASSIGNMENT)
            self.reopen()
            clock.return_value = 2100000000000 * 1000000
            self.client.mailbox()
            self.assertEqual(self.client.accept_offer(ASSIGNMENT)["status"], "accepted")
        calls = [call.args[1] for call in transport.call_args_list]
        self.assertEqual([body.get("command") or body["query"] for body in calls],
                         ["mailbox", "accept", "mailbox", "operation.receipt", "assignment.read"])
        self.assertEqual(calls[1]["requestId"], calls[3]["requestId"])

    def test_complete_can_reconcile_a_lost_accept_but_cannot_do_the_work_for_the_model(self):
        with patch.object(client_module, "http", side_effect=[self.page(), RuntimeError("lost ACK"),
                {"status": "accepted"}]) as transport:
            self.client.pickup(brief=True)
            with self.assertRaisesRegex(RuntimeError, "lost ACK"): self.client.accept_offer(ASSIGNMENT)
            self.reopen()
            self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments),
                             {"status": "acceptance_check", "receipt": {"status": "accepted"}})
        self.assertEqual(transport.call_args.args[1]["query"], "operation.receipt")

    def test_complete_checks_for_corrections_and_stop_before_submitting(self):
        self.accepted()
        for kind in ("follow_up", "authority_revoked", "input_available", "operation_result"):
            with self.subTest(kind=kind), patch.object(client_module, "http", return_value={
                    **self.empty, "nextCursor": 13, "items": [{"id": 13, "kind": kind}]}) as transport:
                result = self.client.complete(ASSIGNMENT, self.arguments)
                self.assertEqual(result["status"], "mailbox_pending")
                self.assertEqual(result["mailbox"]["items"][0]["kind"], kind)
                transport.assert_called_once()
                self.assertEqual(transport.call_args.args[1]["query"], "mailbox")

    def test_complete_uses_one_exact_accepted_report_and_survives_lost_ack_at_both_steps(self):
        self.accepted()
        with patch.object(client_module, "http", side_effect=[
                self.empty, RuntimeError("tool response lost"), self.tool(), RuntimeError("finish response lost"),
                {"status": "completed"}]) as transport:
            for stage in ("tool", "finish"):
                with self.assertRaisesRegex(RuntimeError, stage + " response lost"):
                    self.client.complete(ASSIGNMENT, self.arguments)
                self.reopen()
            for _ in range(2):
                self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments)["status"], "completed")
            with self.assertRaisesRegex(RuntimeError, "different input"):
                self.client.complete(ASSIGNMENT, {"summary": "replacement"})
        calls = [call.args[1] for call in transport.call_args_list]
        self.assertEqual([body.get("command") or body["query"] for body in calls],
                         ["mailbox", "tool", "operation.receipt", "finish", "operation.receipt"])
        self.assertEqual(calls[1]["requestId"], calls[2]["requestId"])
        self.assertEqual(calls[3]["requestId"], calls[4]["requestId"])
        self.assertEqual(calls[3]["result"], self.report)
        self.assertEqual(calls[1]["arguments"], self.arguments)

    def test_complete_rejects_missing_acceptance_and_uncertain_or_invalid_receipts(self):
        with patch.object(client_module, "http") as transport:
            with self.assertRaises(RuntimeError): self.client.complete(ASSIGNMENT, self.arguments)
            transport.assert_not_called()
        self.accepted()
        for receipt in ({"status": "unknown"}, {"status": "rejected"}, {**self.tool(), "isError": True},
                        {**self.tool(), "result": {}}, {**self.tool(), "result": {"outcome": "failed", "completionReport": self.report}}):
            with self.subTest(receipt=receipt), patch.object(client_module, "http", side_effect=[self.empty, receipt]) as transport:
                with self.assertRaises(RuntimeError): self.client.complete(ASSIGNMENT, self.arguments)
                self.assertEqual(transport.call_count, 2)
                self.client.journal_path("native-completion:" + ASSIGNMENT).unlink()

    def test_pending_is_bounded_and_does_not_finish_or_resend(self):
        self.accepted()
        with patch.object(client_module, "http", side_effect=[self.empty] + [{"status": "pending"}] * 8) as transport, patch("time.sleep"):
            result = self.client.complete(ASSIGNMENT, self.arguments)
            self.assertEqual(result["status"], "pending")
            self.assertLessEqual(transport.call_count, 6)
            self.assertEqual([c.args[1]["command"] for c in transport.call_args_list if "command" in c.args[1]], ["tool"])

    @unittest.skipUnless(client_module.VERSION == "11", "requires exact correction references")
    def test_completion_recovers_from_feedback_refusal_before_admission_or_acceptance(self):
        self.accepted()
        comments = [{"commentId": BINDING, "commentUpdatedAt": "2026-12-24T10:00:00.123Z"}]
        key = "native-completion:" + ASSIGNMENT
        for reserved in (False, True):
            with self.subTest(reserved=reserved):
                draft = {"summary": "Earlier draft"}
                feedback = ({"status": "rejected", "code": "muse_feedback_required", "comments": comments}
                            if reserved else client_module.FeedbackRequired(comments))
                with patch.object(client_module, "http", side_effect=[self.empty, feedback]) as transport:
                    self.assertEqual(self.client.complete(ASSIGNMENT, draft), {"status": "feedback_required", "comments": comments})
                original = transport.call_args.args[1]
                saved = json.loads(self.client.journal_path(key).read_text())
                self.assertEqual(saved["command"], original)
                if reserved: self.assertEqual(saved["receipt"], feedback)
                self.reopen()
                steps = [] if reserved else [client_module.OperationReceiptMissing("Original proposal absent")]
                with patch.object(client_module, "http", side_effect=steps + [self.empty, self.tool(), {"status": "completed"}]) as transport:
                    self.assertEqual(self.client.complete(ASSIGNMENT, self.arguments)["status"], "completed")
                bodies = [call.args[1] for call in transport.call_args_list]
                if not reserved:
                    self.assertEqual(bodies[0], {"version": 1, "query": "operation.receipt", "assignmentId": ASSIGNMENT, "requestId": original["requestId"]})
                proposal, finish = bodies[-2:]
                self.assertNotEqual(proposal["requestId"], original["requestId"])
                self.assertEqual(proposal["arguments"], self.arguments)
                self.assertEqual(finish["result"], self.report)
                self.assertEqual(json.loads(self.client.journal_path(key).read_text())["command"], original)
                for marker in (key, key + ":after-feedback:" + original["requestId"], "finish:" + ASSIGNMENT):
                    self.client.journal_path(marker).unlink()

    @unittest.skipUnless(client_module.VERSION == "11", "requires the transport refusal marker")
    def test_feedback_conflict_requires_exact_completion_command_and_bounded_references(self):
        url = ORIGIN + "/api/muse/v1/commands"
        body = {"version": 1, "command": "tool", "name": "paperclip_finish",
                "assignmentId": ASSIGNMENT, "arguments": {"summary": "Result"}, "requestId": BINDING}
        comments = [{"commentId": BINDING, "commentUpdatedAt": "2026-12-24T10:00:00.123Z"}]
        headers = Message(); headers["Content-Type"] = "application/json"
        candidates = [
            (body, comments, 409, client_module.FeedbackRequired),
            ({**body, "name": "get_task_history"}, comments, 409, RuntimeError),
            (body, [{"commentId": "synthetic-private", "commentUpdatedAt": comments[0]["commentUpdatedAt"]}], 409, RuntimeError),
            (body, comments, 403, RuntimeError),
        ]
        for proposed, refs, status, expected in candidates:
            with self.subTest(status=status, proposed=proposed["name"]):
                request = urllib.request.Request(url, client_module.canonical(proposed))
                encoded = client_module.canonical({"code": "muse_feedback_required", "details": {"comments": refs}})
                response = urllib.error.HTTPError(url, status, "Synthetic", headers, io.BytesIO(encoded))
                with patch.object(client_module.HTTP, "open", side_effect=response), self.assertRaises(expected) as failure:
                    client_module.request_json(request, json.load)
                self.assertIs(type(failure.exception), expected)
                if expected is client_module.FeedbackRequired: self.assertEqual(failure.exception.comments, comments)
                self.assertNotIn("synthetic-private", str(failure.exception))

@unittest.skipUnless(client_module.VERSION == "11", "requires the task access client")
class TaskAccessClient(unittest.TestCase):
    setUp = ClientContract.setUp
    tearDown = ClientContract.tearDown
    run_detector = ClientContract.run_detector
    assert_public_request = ClientContract.assert_public_request

    def test_feedback_acknowledgement_uses_only_the_exact_saved_history_receipt(self):
        key = "history:active-corrections"
        revision = "2026-12-24T10:00:00.123Z"
        refs = [{"commentId": BINDING, "commentUpdatedAt": revision}]
        history = {"command": "tool", "name": "get_task_history", "assignmentId": ASSIGNMENT,
                   "arguments": {"commentIds": [BINDING]}}
        result = {"status": "completed", "result": {"comments": [{"id": BINDING, "body": "Use this correction", "updatedAt": revision}]}}
        ack = {"status": "consumed", "comments": refs, "superseded": []}
        with patch.object(client_module, "http", side_effect=[result, RuntimeError("lost acknowledgement"), ack, ack]) as transport:
            self.client.command(key, history)
            with self.assertRaisesRegex(RuntimeError, "did not deliver these correction revisions"):
                self.client.consume_feedback(ASSIGNMENT, key, [{**refs[0], "commentUpdatedAt": "2026-12-24T10:00:00.456Z"}])
            with self.assertRaisesRegex(RuntimeError, "lost acknowledgement"):
                self.client.consume_feedback(ASSIGNMENT, key, refs)
            self.client.close()
            self.client = client_module.Client(BINDING)
            self.assertEqual(self.client.consume_feedback(ASSIGNMENT, key, refs), ack)
            self.assertEqual(self.client.consume_feedback(ASSIGNMENT, key, refs), ack)
        sent = [call.args[1] for call in transport.call_args_list]
        self.assertEqual(sent[1:], [sent[1]] * 3)
        self.assertEqual(sent[1]["historyRequestId"], sent[0]["requestId"])
        self.assertEqual(sent[1]["comments"], refs)
        self.assertTrue(sent[1]["continuationPersisted"])
        self.assertNotEqual(sent[1]["requestId"], sent[0]["requestId"])

    def cli(self, args, body, transport, *, binding=None):
        stdout = io.StringIO()
        with (patch.object(sys, "argv", ["client.py", "--binding", binding or BINDING, *args]),
              patch.object(sys, "stdin", io.StringIO(json.dumps(body))),
              patch.object(client_module, "http", side_effect=transport), redirect_stdout(stdout)):
            client_module.main()
        return json.loads(stdout.getvalue())

    def assert_pickup_recovery(self, pages):
        with patch.object(client_module, "http", return_value=pages["identity"]) as transport:
            status = self.client.status()
        transport.assert_called_once_with(ORIGIN + "/api/muse/v1/queries", {
            "version": 1, "query": "identify", "clientVersion": client_module.VERSION,
        }, CREDENTIAL_NAME)
        self.assertEqual(status["bindingId"], pages["first"]["bindingId"])
        self.client.close()
        path = self.client.directory / "mailbox.json"
        assignment = pages["first"]["offer"]["assignmentId"]
        revision = pages["first"]["offer"]["revision"]
        mailbox = {"query": "mailbox", "after": 0, "includeOffer": True}

        def read(value, response):
            def transport(url, body, credential):
                self.assertEqual(url, ORIGIN + "/api/muse/v1/queries")
                self.assertEqual(credential, CREDENTIAL_NAME)
                self.assertEqual(body, {"version": 1, **value})
                if isinstance(response, Exception):
                    raise response
                return response
            args = ["pickup", "--brief"] if value == mailbox else ["query"]
            observed = Mock(side_effect=transport)
            result = self.cli(args, value, observed)
            observed.assert_called_once()
            return result

        with self.assertRaisesRegex(RuntimeError, "lost response"):
            read(mailbox, RuntimeError("lost response"))
        self.assertFalse(path.exists())
        duplicate = read(mailbox, pages["duplicate"])
        self.assertNotIn("offer", duplicate)
        self.assertNotIn("directReply", duplicate)
        self.assertIn("recoverRevision", duplicate["instructions"])
        request = {"query": "assignment.read", "assignmentId": duplicate["assignmentId"],
                   "recoverRevision": duplicate["revision"]}
        self.assertEqual((request["assignmentId"], request["recoverRevision"]), (assignment, revision))
        for name in ("duplicate", "mixed", "empty"):
            read(mailbox, pages["first"])
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            with closing(client_module.Client(BINDING)) as client:
                self.assertEqual(client.saved_offer(assignment), pages["first"]["offer"])
            self.assertEqual(read(mailbox, pages[name]), pages[name])
            before = path.read_bytes()
            self.assertEqual(json.loads(before)["ackedThrough"], 0)
            self.assertEqual(json.loads(before)["batch"], pages[name])
            result = read(request, pages["recovered"])
            self.assertEqual(result["original"]["assignmentId"], assignment)
            self.assertEqual(result["original"]["revision"], revision)
            self.assertNotIn("offer", result)
            self.assertNotIn("directReply", result)
            self.assertEqual(path.read_bytes(), before)
            with closing(client_module.Client(BINDING)) as client:
                with self.assertRaisesRegex(RuntimeError, "No matching offer"):
                    client.saved_offer(assignment)
        controls = ("held", "stopped") if client_module.VERSION == "11" else ("stopped",)
        for name in controls:
            page = read(mailbox, pages[name])
            self.assertNotIn("recoverRevision", page.get("instructions", ""))
            self.assertNotIn("offer", page)
            self.assertNotIn("directReply", page)
        self.assertFalse(self.client.journal_path("accept:" + assignment).exists())
        self.assertEqual(json.loads(path.read_bytes())["ackedThrough"], 0)

    def test_installed_cli_queries_live_data_without_admission(self):
        self.client.close()
        operations = {
            "identify": {"clientVersion": "11"},
            "task.list": {},
            "task.search": {"text": "release notes"},
            "task.read": {"issueId": ASSIGNMENT},
            "task.history": {"issueId": ASSIGNMENT},
            "task.document.read": {"issueId": ASSIGNMENT, "key": "plan"},
            "agent.list": {"queryText": "Sam"},
            "person.list": {"queryText": "Sam"},
            "project.list": {"queryText": "Release"},
        }
        fact = "initial"
        def transport(url, body, token):
            self.assertEqual(url, ORIGIN + "/api/muse/v1/queries")
            self.assertEqual(token, CREDENTIAL_NAME)
            self.assertEqual(body, {"version": 1, "query": body["query"], **operations[body["query"]]})
            return {**identity(), "fact": fact} if body["query"] == "identify" else {"fact": fact}
        for fact in ("initial", "changed after pairing"):
            for name, fields in operations.items():
                with self.subTest(query=name, fact=fact):
                    expected = {**identity(), "fact": fact} if name == "identify" else {"fact": fact}
                    self.assertEqual(self.cli(["query"], {"query": name, **fields}, transport), expected)
        self.assertFalse((self.client.directory / "journal").exists())
        self.assertFalse((self.client.directory / "mailbox.json").exists())

    def test_installed_cli_reconciles_exact_direct_requests_under_current_authority(self):
        self.client.close()
        person = "synthetic-user"
        commands = [
            {"command": "task.create", "title": "Review notes", "projectId": ASSIGNMENT, "assigneeAgentId": SCOPE["agentId"], "status": "backlog"},
            {"command": "task.update", "issueId": ASSIGNMENT, "assigneeUserId": person, "status": "todo", "description": None},
            {"command": "task.comment", "issueId": ASSIGNMENT, "body": "Exact comment"},
            {"command": "turn.request", "prompt": "Find the actual evidence"},
            {"command": "work.request", "issueId": ASSIGNMENT},
        ]
        for command in commands:
            with self.subTest(command=command["command"]):
                key = command["command"] + ":requested-effect"
                journal = self.client.journal_path(key)
                calls = []
                outcome = {"status": "completed", "issueId": ASSIGNMENT, "url": ORIGIN + "/issues/CMP-1"}
                def transport(url, body, token):
                    self.assertEqual(url, ORIGIN + "/api/muse/v1/commands")
                    self.assertEqual(token, CREDENTIAL_NAME)
                    self.assertEqual({k: v for k, v in body.items() if k != "requestId"}, {"version": 1, **command})
                    self.assertEqual(json.loads(journal.read_text())["command"], body)
                    calls.append(body)
                    if len(calls) == 1: raise TimeoutError()
                    if len(calls) == 4: raise RuntimeError("Synthetic current authority denied")
                    return outcome
                with self.assertRaises(TimeoutError):
                    self.cli(["command", "--key", key], command, transport)
                self.assertEqual(self.cli(["command", "--key", key], command, transport), outcome)
                self.assertEqual(self.cli(["command", "--key", key], command, transport), outcome)
                with self.assertRaisesRegex(RuntimeError, "current authority denied"):
                    self.cli(["command", "--key", key], command, transport)
                observed = self.cli(["receipt", "--key", key], {}, transport)
                self.assertEqual(observed["requestId"], calls[0]["requestId"])
                self.assertNotIn("receipt", observed)
                changed = {**command, "requestId": "50000000-0000-4000-8000-000000000002"}
                with self.assertRaisesRegex(RuntimeError, "different input"):
                    self.cli(["command", "--key", key], changed, transport)
                with self.assertRaisesRegex(RuntimeError, "different input"):
                    self.cli(["command", "--key", key], {**command, "unexpected": True}, transport)
                self.assertEqual(calls, [calls[0]] * 4)

    def real_v10(self):
        path = client_path.parent.parent / "v10" / "client.py"
        previous_spec = importlib.util.spec_from_file_location("muse_client_v10", path)
        previous = importlib.util.module_from_spec(previous_spec)
        previous_spec.loader.exec_module(previous)
        return previous

    def configure_real_v10(self, *, settled=False):
        self.client.close()
        shutil.rmtree(self.client.directory)
        previous_root = client_module.ROOT.with_name("v10")
        previous_root.mkdir()
        previous = self.real_v10()
        instructions = client_path.parent.parent / "v10" / "instructions.md"
        (previous_root / "instructions.md").write_bytes(instructions.read_bytes())
        patches = {"ROOT": previous_root, "HOOK_ROOT": client_module.HOOK_ROOT, "SKILL_ROOT": client_module.SKILL_ROOT}
        with patch.multiple(previous, **patches):
            old = previous.Client(BINDING)
            try:
                old.configure(ORIGIN, SCOPE)
                old.remember_identity(identity())
                old_body = {"command": "task.create", "title": "Prepared before upgrade"}
                if settled:
                    with patch.object(previous, "http", return_value={"status": "created", "issueId": ASSIGNMENT}):
                        old.command("create:original", old_body)
                else:
                    with patch.object(previous, "http", side_effect=TimeoutError()), self.assertRaises(TimeoutError):
                        old.command("create:original", old_body)
                previous.save_text(old.directory / "work-continuations" / (ASSIGNMENT + ".json"), '{"workState":"saved before upgrade"}')
                previous.save(old.directory / "mailbox.json", {"bindingId": BINDING, "generation": 1, "ackedThrough": 12})
                return old.directory, old_body, old.journal_path("create:original")
            finally:
                old.close()

    def test_upgrade_uses_v10_lock_and_original_command_id_and_keeps_existing_detector_binding(self):
        previous, command, journal = self.configure_real_v10()
        original = journal.read_bytes()
        work = previous / "work-continuations" / (ASSIGNMENT + ".json")
        original_work = work.read_bytes()
        lock = (previous / "client.lock").stat().st_ino
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        old_wrapper = wrapper.read_bytes()
        active_wrapper = wrapper.with_name(wrapper.stem + "-2.sh")
        shutil.copy2(wrapper, active_wrapper)
        other_hook = wrapper.with_name("unrelated.sh")
        other_hook.write_text("unrelated\n")
        with self.assertRaisesRegex(RuntimeError, "upgrade command first"):
            client_module.Client(BINDING)
        calls = []
        def transport(url, body, token):
            self.assertEqual(token, CREDENTIAL_NAME)
            self.assertEqual(url, ORIGIN + "/api/muse/v1/queries")
            if body.get("clientVersion") == "11":
                self.assertIn('v11/detector.sh" "' + BINDING + '" v10', active_wrapper.read_text())
                self.assertIn('MUSE_STATE="$HOME/.config/paperclip-muse/v10/$MUSE_BINDING"', self.client.skill_path().read_text())
                self.assertEqual(json.loads((previous / "connection.json").read_text())["minimumClientVersion"], "11")
            calls.append(body)
            return identity()
        result = self.cli(["upgrade", "--hook-script", str(active_wrapper)], {}, transport)
        self.assertEqual(result["statePath"], str(previous))
        self.assertEqual(result["detectorScriptPath"], str(active_wrapper))
        self.assertEqual(calls, [{"version": 1, "query": "identify"}, {"version": 1, "query": "identify", "clientVersion": "11"}])
        self.assertEqual(journal.read_bytes(), original)
        self.assertEqual(work.read_bytes(), original_work)
        self.assertEqual((previous / "client.lock").stat().st_ino, lock)
        self.assertFalse((client_module.ROOT / BINDING).exists())
        self.assertEqual(wrapper.read_bytes(), old_wrapper)
        self.assertIn('v11/detector.sh" "' + BINDING + '" v10', active_wrapper.read_text())
        self.assertEqual(other_hook.read_text(), "unrelated\n")
        self.assertIn('MUSE_STATE="$HOME/.config/paperclip-muse/v10/$MUSE_BINDING"', self.client.skill_path().read_text())
        output, requests = self.run_detector(response={"version": 1, "signal": {"reference": "sha256:" + "a" * 64}}, wrapper=active_wrapper)
        self.assert_public_request(requests)
        self.assertIn('v11/client.py" --binding ' + BINDING + " pickup --brief", output)
        def pickup(url, body, token):
            self.assertEqual(token, CREDENTIAL_NAME)
            self.assertEqual(url, ORIGIN + "/api/muse/v1/queries")
            self.assertEqual(body, {"version": 1, "query": "mailbox", "after": 12, "includeOffer": True})
            return {"bindingId": BINDING, "generation": 1, "items": [], "nextCursor": 12}
        self.assertEqual(self.cli(["pickup", "--brief"], {}, pickup)["nextCursor"], 12)
        self.assertEqual(self.cli(["status"], {}, transport)["detectorScriptPath"], str(active_wrapper))
        self.assertEqual(wrapper.read_bytes(), old_wrapper)
        def reconcile(url, body, token):
            self.assertEqual(body, json.loads(original)["command"])
            return {"status": "created", "issueId": ASSIGNMENT}
        self.assertEqual(self.cli(["command", "--key", "create:original"], command, reconcile)["status"], "created")

    def test_managed_inline_detector_upgrade_keeps_the_registered_copy_and_private_source_distinct(self):
        previous, _, journal = self.configure_real_v10(settled=True)
        original = journal.read_bytes()
        source = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        registered = source.with_name(source.stem + "-2.sh")
        registered.write_bytes(source.read_bytes())
        registered.chmod(0o660)
        transport = Mock(return_value=identity())
        with self.assertRaisesRegex(RuntimeError, "registered detector"):
            self.cli(["upgrade", "--hook-script", str(registered)], {}, transport)
        transport.assert_not_called()
        self.assertFalse((previous / "v11-upgrade.json").exists())
        script = Path(__file__).resolve().parents[4] / "scripts/muse-managed-upgrade.mjs"
        args = ["node", str(script), ORIGIN, BINDING, "1", SCOPE["companyId"], SCOPE["agentId"]]
        for index, invalid in ((2, ORIGIN + "/?code=private"), (3, BINDING + "-2"), (4, "0"), (5, "x\ny"), (6, "")):
            rejected = subprocess.run([*args[:index], invalid, *args[index + 1:]], capture_output=True, timeout=5)
            self.assertEqual((rejected.returncode, rejected.stdout), (2, b""))
            self.assertNotIn(b"private", rejected.stderr)
        plan = subprocess.check_output(args, text=True, timeout=5)
        self.assertIn(hashlib.sha256(registered.read_bytes()).hexdigest(), plan)
        for asset in client_module.REQUIRED_ASSETS:
            self.assertIn(hashlib.sha256((client_module.ROOT / asset).read_bytes()).hexdigest(), plan)
        replacement = json.loads(next(line for line in plan.splitlines() if line.startswith('{"script":')))["script"]
        self.assertIn(hashlib.sha256(replacement.encode()).hexdigest(), plan)
        registered.write_text(replacement)
        with self.assertRaisesRegex(RuntimeError, "upgrade command first"):
            self.cli(["pickup", "--brief"], {}, transport)
        transport.assert_not_called()
        upgrade = ["upgrade", "--hook-script", str(source)]
        for mode in (upgrade, upgrade, ["status"]):
            self.assertEqual(self.cli(mode, {}, transport)["detectorScriptPath"], str(source))
            self.assertEqual(source.read_bytes(), registered.read_bytes())
            self.assertEqual(stat.S_IMODE(registered.stat().st_mode), 0o660)
            self.assertEqual(stat.S_IMODE(source.stat().st_mode), 0o700)
        self.assertEqual(journal.read_bytes(), original)
        output, requests = self.run_detector(response={"version": 1, "signal": {"reference": "sha256:" + "a" * 64}},
                                             wrapper=registered, managed=True)
        self.assert_public_request(requests)
        self.assertIn('v11/client.py" --binding ' + BINDING + " pickup --brief", output)

    def test_legacy_worker_cannot_open_upgraded_binding_after_reconfigure(self):
        previous, _, journal = self.configure_real_v10()
        original = journal.read_bytes()
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        self.cli(["upgrade", "--hook-script", str(wrapper)], {}, lambda *_: identity())
        configure = ["configure", "--origin", ORIGIN, "--company-id", SCOPE["companyId"], "--company-name", SCOPE["companyName"],
                     "--agent-id", SCOPE["agentId"], "--agent-name", SCOPE["agentName"]]
        transport = Mock(return_value=identity())
        self.cli(configure, {}, transport)
        transport.assert_not_called()
        self.cli(["status"], {}, transport)
        self.assertEqual(json.loads((previous / "connection.json").read_text())["minimumClientVersion"], "11")
        old = self.real_v10()
        transport.reset_mock()
        worker = old.Client.__new__(old.Client)
        with patch.multiple(old, ROOT=previous.parent, http=transport):
            try:
                with self.assertRaisesRegex(RuntimeError, "Unexpected connection profile"):
                    worker.__init__(BINDING)
            finally:
                worker.close()
        transport.assert_not_called()
        self.assertEqual(journal.read_bytes(), original)

    def test_upgrade_publication_failure_does_not_register_v11(self):
        previous, _, journal = self.configure_real_v10()
        original = journal.read_bytes()
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        old_wrapper = wrapper.read_bytes()
        old_skill = self.client.skill_path().read_bytes()
        transport = Mock(return_value=identity())
        with patch.object(client_module, "save_text", side_effect=OSError("Synthetic failed publication")), self.assertRaises(OSError):
            self.cli(["upgrade", "--hook-script", str(wrapper)], {}, transport)
        self.assertEqual([call.args[1] for call in transport.call_args_list], [{"version": 1, "query": "identify"}])
        self.assertEqual(wrapper.read_bytes(), old_wrapper)
        self.assertEqual(self.client.skill_path().read_bytes(), old_skill)
        self.assertEqual(journal.read_bytes(), original)
        self.assertFalse(json.loads((previous / "v11-upgrade.json").read_text())["published"])

    def test_upgrade_checks_authenticated_scope_and_resumes_interrupted_publication(self):
        previous, _, journal = self.configure_real_v10()
        original = journal.read_bytes()
        canonical = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        wrapper = canonical.with_name(canonical.stem + "-2.sh")
        shutil.copy2(canonical, wrapper)
        upgrade = ["upgrade", "--hook-script", str(wrapper)]
        old_wrapper = wrapper.read_bytes()
        old_skill = self.client.skill_path().read_bytes()
        old_server = {**identity(), "supportedClientVersions": ["10"]}
        detector = client_module.ROOT / "detector.sh"
        detector_bytes = detector.read_bytes()
        detector.unlink()
        transport = Mock(return_value=identity())
        with self.assertRaisesRegex(RuntimeError, "Install all three verified v11 assets"):
            self.cli(upgrade, {}, transport)
        transport.assert_not_called()
        self.assertFalse((previous / "v11-upgrade.json").exists())
        self.assertEqual(wrapper.read_bytes(), old_wrapper)
        detector.write_bytes(detector_bytes)
        for altered in ({"generation": 2}, {"agentId": ASSIGNMENT}, {"companyId": ASSIGNMENT}):
            with self.subTest(altered=altered), self.assertRaises(RuntimeError):
                self.cli(upgrade, {}, lambda *_: {**identity(), **altered})
            self.assertFalse((previous / "v11-upgrade.json").exists())
            self.assertEqual(wrapper.read_bytes(), old_wrapper)
        unversioned_old_server = {key: value for key, value in old_server.items() if key != "supportedClientVersions"}
        for response in (unversioned_old_server, old_server):
            transport = Mock(return_value=response)
            with self.assertRaisesRegex(RuntimeError, "has not advertised support"):
                self.cli(upgrade, {}, transport)
            transport.assert_called_once()
            self.assertFalse((previous / "v11-upgrade.json").exists())
            self.assertEqual(wrapper.read_bytes(), old_wrapper)
            self.assertEqual(self.client.skill_path().read_bytes(), old_skill)
        fsync = os.fsync
        hook_directory = client_module.HOOK_ROOT.stat()
        def interrupt_hook_publication(fd):
            opened = os.fstat(fd)
            if (opened.st_dev, opened.st_ino) == (hook_directory.st_dev, hook_directory.st_ino):
                raise OSError("Synthetic failed wrapper directory sync")
            fsync(fd)
        transport = Mock(return_value=identity())
        with patch.object(client_module.os, "fsync", side_effect=interrupt_hook_publication), self.assertRaisesRegex(OSError, "directory sync"):
            self.cli(upgrade, {}, transport)
        self.assertEqual([call.args[1] for call in transport.call_args_list], [{"version": 1, "query": "identify"}])
        marker = json.loads((previous / "v11-upgrade.json").read_text())
        self.assertEqual(marker, {"generation": 1, "published": False, "hookScript": wrapper.name})
        self.assertIn('v11/detector.sh" "' + BINDING + '" v10', wrapper.read_text())
        with patch.object(client_module.os, "fsync", side_effect=interrupt_hook_publication), self.assertRaisesRegex(OSError, "directory sync"):
            self.cli(["pickup", "--brief"], {}, transport)
        self.assertEqual([call.args[1] for call in transport.call_args_list], [{"version": 1, "query": "identify"}] * 2)
        with self.assertRaisesRegex(RuntimeError, "has not advertised support"):
            self.cli(["status"], {}, lambda *_: old_server)
        expected_identify = [{"version": 1, "query": "identify"}, {"version": 1, "query": "identify", "clientVersion": "11"}]
        for error in (RuntimeError("Synthetic registration refused"), TimeoutError("Synthetic registration response lost")):
            transport = Mock(side_effect=[identity(), error])
            with self.assertRaises(type(error)):
                self.cli(["pickup", "--brief"], {}, transport)
            self.assertEqual([call.args[1] for call in transport.call_args_list], expected_identify)
            self.assertEqual(json.loads((previous / "v11-upgrade.json").read_text()), marker)
        transport = Mock(return_value=identity())
        result = self.cli(["status"], {}, transport)
        self.assertEqual([call.args[1] for call in transport.call_args_list], expected_identify)
        self.assertEqual(result["localClientVersion"], "11")
        self.assertEqual(result["detectorScriptPath"], str(wrapper))
        self.assertEqual(canonical.read_bytes(), old_wrapper)
        self.assertIn('v11/detector.sh" "' + BINDING + '" v10', wrapper.read_text())
        self.assertTrue(json.loads((previous / "v11-upgrade.json").read_text())["published"])
        self.assertEqual(journal.read_bytes(), original)

    def test_upgrade_verifies_an_already_upgraded_canonical_detector_in_place(self):
        previous, _, journal = self.configure_real_v10()
        original = journal.read_bytes()
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        upgrade = ["upgrade", "--hook-script", str(wrapper)]
        transport = Mock(return_value=identity())
        self.assertEqual(self.cli(upgrade, {}, transport)["detectorScriptPath"], str(wrapper))
        wrapper_inode = wrapper.stat().st_ino
        # A previous v11 candidate did not record the selected hook. Require
        # the explicit registration again and preserve the existing v10 state.
        client_module.save(previous / "v11-upgrade.json", {"generation": 1, "published": True})
        transport.reset_mock()
        with self.assertRaisesRegex(RuntimeError, "exact registered detector"):
            self.cli(["status"], {}, transport)
        transport.assert_not_called()
        for _ in range(2):
            self.assertEqual(self.cli(upgrade, {}, transport)["detectorScriptPath"], str(wrapper))
            self.assertEqual(wrapper.stat().st_ino, wrapper_inode)
        self.assertEqual(journal.read_bytes(), original)

    def test_upgrade_refuses_unknown_or_linked_detector_paths_without_registration(self):
        previous, _, journal = self.configure_real_v10()
        original = journal.read_bytes()
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        original_wrapper = wrapper.read_bytes()
        outside = Path(self.temporary.name) / wrapper.name
        arbitrary = wrapper.with_name("different-hook.sh")
        symlink = wrapper.with_name(wrapper.stem + "-2.sh")
        wrong_script = wrapper.with_name(wrapper.stem + "-3.sh")
        shutil.copy2(wrapper, outside)
        shutil.copy2(wrapper, arbitrary)
        symlink.symlink_to(outside)
        shutil.copy2(wrapper, wrong_script)
        wrong_script.write_text("#!/usr/bin/env bash\nexit 0\n")
        transport = Mock(return_value=identity())
        for path in (outside, arbitrary, symlink, wrong_script):
            with self.subTest(path=path.name), self.assertRaisesRegex(RuntimeError, "registered detector"):
                self.cli(["upgrade", "--hook-script", str(path)], {}, transport)
        transport.assert_not_called()
        self.assertFalse((previous / "v11-upgrade.json").exists())
        self.assertEqual(wrapper.read_bytes(), original_wrapper)
        self.assertEqual(outside.read_bytes(), original_wrapper)
        self.assertEqual(journal.read_bytes(), original)

    def test_fresh_candidate_uses_release_pins_and_an_isolated_journal(self):
        previous, command, journal = self.configure_real_v10()
        old_hook = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        preserved = {p: p.read_bytes() for p in (journal, previous / "mailbox.json", old_hook, self.client.skill_path())}
        binding = "50000000-0000-4000-8000-000000000001"
        directory = client_module.ROOT / binding
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + binding + ".sh")
        script = Path(__file__).resolve().parents[4] / "scripts/muse-fresh-install.mjs"
        args = ["node", str(script), ORIGIN, binding, "3", SCOPE["companyId"], SCOPE["agentId"]]
        setup = ["configure", "--origin", ORIGIN, "--company-id", SCOPE["companyId"], "--company-name", SCOPE["companyName"],
                 "--agent-id", SCOPE["agentId"], "--agent-name", SCOPE["agentName"]]
        offline = Mock()
        self.assertEqual(self.cli(setup, {}, offline, binding=binding)["version"], "11")
        offline.assert_not_called()
        self.assertFalse(wrapper.exists())
        current = {**identity(), "generation": 3, "bindingId": binding, "idleOperations": ["task.update"]}
        transport = Mock(return_value=current)
        status = self.cli(["status"], {}, transport, binding=binding)
        transport.assert_called_once_with(ORIGIN + "/api/muse/v1/queries", {"version": 1, "query": "identify", "clientVersion": "11"},
                                          "custom.paperclip-muse-" + binding)
        self.assertEqual((status["statePath"], status["localClientVersion"], status["localPendingCommands"]), (str(directory), "11", 0))
        self.assertIn("task.update", status["idleOperations"])
        self.assertEqual(json.loads((directory / "receiver.json").read_text())["bindingId"], binding)
        self.assertIn('"generation": 3', Path(status["skillPath"]).read_text())
        self.assertEqual(stat.S_IMODE(wrapper.stat().st_mode), 0o700)
        self.assertEqual(wrapper.read_text(), f'#!/usr/bin/env bash\nexec bash "$HOME/.config/paperclip-muse/v11/detector.sh" "{binding}"\n')
        sent = Mock(return_value={"status": "created", "issueId": ASSIGNMENT})
        self.cli(["command", "--key", "create:original"], command, sent, binding=binding)
        sent.assert_called_once()
        fresh = json.loads((directory / "journal" / journal.name).read_text())
        self.assertNotEqual(fresh["command"]["requestId"], json.loads(journal.read_text())["command"]["requestId"])
        self.assertEqual({p: p.read_bytes() for p in preserved}, preserved)
        self.assertFalse((previous.parent / binding).exists())

        plan = subprocess.check_output(args, text=True, timeout=5)
        self.assertIn(ORIGIN + "/api/muse/v1/assets/11/", plan)
        self.assertIn(hashlib.sha256(wrapper.read_bytes()).hexdigest(), plan)
        manifest = {"version": 1, "assetVersion": 11, "clientVersion": "11", "assets": {}}
        for asset in client_module.REQUIRED_ASSETS:
            digest = hashlib.sha256((client_module.ROOT / asset).read_bytes()).hexdigest()
            self.assertIn(digest, plan)
            manifest["assets"][asset] = {"sha256": digest}
        raw = json.dumps(manifest, separators=(",", ":")).encode()
        self.assertIn(hashlib.sha256(raw).hexdigest(), plan)
        self.assertNotIn("pairing_ticket", plan)
        self.assertNotIn("hooks.update", plan)
        self.assertNotIn(hashlib.sha256(wrapper.read_bytes().rstrip(b"\n") + b" v10\n").hexdigest(), plan)
        for index, invalid in ((2, ORIGIN + "/?code=private"), (3, binding + "-2"), (4, "0"), (5, "x\ny"), (6, "")):
            rejected = subprocess.run([*args[:index], invalid, *args[index + 1:]], capture_output=True, timeout=5)
            self.assertEqual((rejected.returncode, rejected.stdout), (2, b""))
            self.assertNotIn(b"private", rejected.stderr)

    def test_fresh_configuration_waits_for_authorized_version_before_publishing(self):
        self.client.close()
        shutil.rmtree(self.client.directory)
        wrapper = client_module.HOOK_ROOT / ("paperclip-muse-" + BINDING + ".sh")
        wrapper.unlink()
        self.client.skill_path().unlink()
        args = ["configure", "--origin", ORIGIN, "--company-id", SCOPE["companyId"], "--company-name", SCOPE["companyName"],
                "--agent-id", SCOPE["agentId"], "--agent-name", SCOPE["agentName"]]
        transport = Mock()
        self.assertTrue(self.cli(args, {}, transport)["configured"])
        transport.assert_not_called()
        for supports in (["10"], ["10", "11"]):
            if "11" in supports:
                self.assertEqual(self.cli(["status"], {}, lambda *_: identity())["generation"], 1)
                self.assertTrue(wrapper.exists())
                self.assertTrue(self.client.skill_path().exists())
                continue
            with self.assertRaisesRegex(RuntimeError, "has not advertised support"):
                self.cli(["status"], {}, lambda *_: {**identity(), "supportedClientVersions": supports})
            self.assertFalse(wrapper.exists())
            self.assertFalse(self.client.skill_path().exists())
            self.assertFalse((self.client.directory / "receiver.json").exists())

if __name__ == "__main__":
    if sys.argv[1:] == ["--detector-status"]:
        proof = json.load(sys.stdin)
        BINDING, SCOPE = proof["statuses"][0]["bindingId"], proof["scope"]
        CREDENTIAL_NAME = "custom.paperclip-muse-" + BINDING
        fixture = ClientContract()

        def check_status():
            fixture.client.close()
            for status in proof["statuses"]:
                stdout = io.StringIO()
                with (patch.object(sys, "argv", ["client.py", "--binding", BINDING, "status"]),
                      patch.object(client_module, "http", return_value=copy.deepcopy(status)) as transport,
                      redirect_stdout(stdout)):
                    client_module.main()
                transport.assert_called_once_with(ORIGIN + "/api/muse/v1/queries",
                    {"version": 1, "query": "identify", "clientVersion": client_module.VERSION}, CREDENTIAL_NAME)
                result = json.loads(stdout.getvalue())
                fixture.assertEqual(result["localClientVersion"], client_module.VERSION)
                fixture.assertEqual({key: result[key] for key in status}, status)
                fixture.assertEqual(result.get("instructions"), status.get("instructions"))

        case = unittest.FunctionTestCase(check_status, setUp=fixture.setUp, tearDown=fixture.tearDown)
        sys.exit(0 if unittest.TextTestRunner().run(case).wasSuccessful() else 1)
    if sys.argv[1:] == ["--pickup-recovery"]:
        sequence = json.load(sys.stdin)
        BINDING, SCOPE = sequence["first"]["bindingId"], sequence["scope"]
        CREDENTIAL_NAME = "custom.paperclip-muse-" + BINDING
        fixture = TaskAccessClient()
        case = unittest.FunctionTestCase(lambda: fixture.assert_pickup_recovery(sequence),
                                         setUp=fixture.setUp, tearDown=fixture.tearDown)
        sys.exit(0 if unittest.TextTestRunner().run(case).wasSuccessful() else 1)
    if sys.argv[1:] == ["--legacy-late-correction"]:
        proof = json.load(sys.stdin)
        fixture = WorkerRoundTrips()
        case = unittest.FunctionTestCase(lambda: fixture.assert_legacy_late_correction(proof),
                                         setUp=fixture.setUp, tearDown=fixture.tearDown)
        sys.exit(0 if unittest.TextTestRunner().run(case).wasSuccessful() else 1)
    if sys.argv[1:] == ["--receiver-sequence"]:
        sequence = json.load(sys.stdin)
        BINDING, ORIGIN, SCOPE = sequence["bindingId"], sequence["origin"], sequence["scope"]
        CREDENTIAL_NAME = "custom.paperclip-muse-" + BINDING
        fixture = ClientContract()
        def exercise_server_batch():
            fixture.assert_receiver_sequence(sequence["responses"])
            page = sequence["firstPage"]
            with patch.object(client_module, "http", return_value=page) as transport:
                result = fixture.client.pickup() if "offer" in page else fixture.client.mailbox()
                fixture.assertEqual(result, page)
                transport.assert_called_once()
                fixture.assertEqual(bool(transport.call_args.args[1].get("includeOffer")), "offer" in page)
        case = unittest.FunctionTestCase(exercise_server_batch, setUp=fixture.setUp, tearDown=fixture.tearDown)
        result = unittest.TextTestRunner().run(case)
        if result.wasSuccessful():
            print(json.dumps({"outputs": ["wake", "idle", "wake", "duplicate", "wake", "idle"], "providerAcknowledgement": "not_observed"}))
        sys.exit(0 if result.wasSuccessful() else 1)
    unittest.main()
