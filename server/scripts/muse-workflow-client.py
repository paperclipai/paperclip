"""Scripted decisions for the disposable loopback smoke. OAuth stays in the HTTP peer."""
import importlib.util
import json
from pathlib import Path
import sys

source = Path(__file__).resolve().parents[1] / "src/services/scripts/v10"
spec = importlib.util.spec_from_file_location("worker", source / "client.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
case = json.loads(input())


def transport(url, body, credential):
    assert credential == "custom.paperclip-muse-" + case["binding"]
    assert url == "https://paperclip.invalid/api/muse/v1/" + ("queries" if "query" in body else "commands")
    print(json.dumps({"request": body}), flush=True)
    return json.loads(input())


worker.http = transport
client = worker.Client(case["binding"])


def incorporate():
    # The scripted peer has already checked the actual command receipts, answer
    # and history on this turn. Do not skip a new event while advancing.
    page = client.mailbox()
    for item in page["items"]:
        ref = item["references"]
        if item["kind"] == "readiness_challenge":
            assert case["stage"] == "configure" and ref["nonce"] == case["challenge"]
        elif item["kind"] == "operation_result":
            assert ref["requestId"] in case["observed"]
        elif item["kind"] == "input_available":
            assert ref["requestId"] == case["consumed"]
        elif item["kind"] == "follow_up":
            assert ref["commentId"] == case["correction"] and ref["consumed"] is True
        else:
            raise AssertionError("Unexpected unprocessed mailbox item")
    client.mailbox(acknowledge=page["nextCursor"])
    return page["nextCursor"]


def exercise():
    stage = case["stage"]
    if stage == "configure":
        (worker.ROOT / "instructions.md").write_bytes((source / "instructions.md").read_bytes())
        client.configure("https://paperclip.invalid", case["scope"])
        client.remember_identity(client.query({"query": "identify"}))
        return {"cursor": incorporate()}
    if stage == "pickup":
        page = client.pickup(brief=True)
        saved = json.loads((client.directory / "mailbox.json").read_text())["batch"]
        if "offer" in saved:
            full = saved["offer"]
            assert page["offer"]["toolNames"] == [tool["operationId"] for tool in full["tools"]]
            expected = {k: v for k, v in full.items() if k != "tools"}
            if "directReply" in page:
                envelope = json.loads(full["text"])
                prompt = envelope["task"]["prompt"]
                before, guide = prompt.split("Chat mode directive:\n")
                _, after = guide.split("\nCurrent composer mode: standard.")
                preview = json.loads(page["offer"]["text"])
                shown = preview["task"]["prompt"]
                assert shown.startswith(before) and shown.endswith(after)
                assert "batch.offer.text" in shown and len(shown) < len(prompt) / 2
                envelope["task"]["prompt"] = shown
                assert preview == envelope
                expected["text"] = page["offer"]["text"]
            assert {k: v for k, v in page["offer"].items() if k != "toolNames"} == expected
        result = {"page": page, "fullBytes": len(worker.canonical(saved)), "briefBytes": len(worker.canonical(page))}
        if "directReply" in page:
            result["directReply"] = page["directReply"]
            result["directReplyBytes"] = len(worker.canonical(page["directReply"]))
        return result
    if stage == "drain":
        return {"cursor": incorporate()}
    assignment = case["assignmentId"]
    if stage == "accept":
        if case.get("directReply"):
            receipt = client.accept_offer(assignment, acknowledge=case["cursor"])
        else:
            receipt = client.accept_offer(assignment)
        assert receipt["status"] == "accepted" and receipt["completionTool"]["operationId"] == "paperclip_finish"
        if not case.get("directReply"):
            client.mailbox(acknowledge=case["cursor"])
        return {"status": receipt["status"], "completionToolBytes": len(worker.canonical(receipt["completionTool"]))}
    assert stage == "complete"
    if not case.get("directReply"):
        incorporate()
    result = client.complete(assignment, case["arguments"])
    assert result["status"] == "completed"
    # Duplicate the entire helper invocation. The peer also checks command count.
    assert client.complete(assignment, case["arguments"]) == result
    journal = json.loads(client.journal_path("finish:" + assignment).read_text())
    return {"report": journal["command"]["result"]}


try:
    print(json.dumps({"result": exercise()}), flush=True)
finally:
    client.close()
