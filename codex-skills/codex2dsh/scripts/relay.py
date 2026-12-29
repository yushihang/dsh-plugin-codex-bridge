#!/usr/bin/env python3
"""DSH desktop inbox client. No host/session access; queue-only, bounded wait.

Commands:
  list    read the host's published session index
  send    queue a prompt into an existing session
  task    let the running DSH host create/reuse a workspace and session, then
          queue the first prompt (requires the host's "task" capability)
  status  wait for a receipt of one stable request id
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time

SAFE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}\Z")
REASONING_EFFORT = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}\Z")


def identifier(value):
    if not SAFE_ID.fullmatch(value):
        raise argparse.ArgumentTypeError("Use a safe nonempty ID without path separators")
    return value


def read_json(path):
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"Expected JSON object: {path}")
    return value


def emit(value):
    print(json.dumps(value, ensure_ascii=False, indent=2), flush=True)


def check_requested_selection(receipt, model, reasoning_effort):
    """Verify an existing receipt belongs to the same requested selection."""
    if model is None and reasoning_effort is None:
        return
    requested = receipt.get("requestedModelSelection")
    if not isinstance(requested, dict):
        raise ValueError("Existing receipt does not record model selection; use a new ID")
    if model is not None and requested.get("model") != model:
        raise ValueError("Existing receipt belongs to a different model selection; use a new ID")
    if reasoning_effort is not None and requested.get("reasoningEffort") != reasoning_effort:
        raise ValueError("Existing receipt belongs to a different reasoning effort; use a new ID")


def check_effective_selection(receipt, model, reasoning_effort):
    """Require a successful receipt to prove the effective model/effort."""
    if model is None and reasoning_effort is None:
        return
    if receipt.get("ok") is not True or receipt.get("accepted") is not True:
        return
    selection = receipt.get("modelSelection")
    if not isinstance(selection, dict):
        raise ValueError("Receipt did not report an applied model selection; do not treat it as effective")
    if model is not None:
        effective_model = selection.get("model")
        provider = selection.get("provider")
        if not isinstance(effective_model, str) or not effective_model:
            raise ValueError("Receipt is missing effective model information")
        candidates = {effective_model}
        if isinstance(provider, str) and provider:
            candidates.add(f"{provider}/{effective_model}")
        if model not in candidates:
            raise ValueError(f"Receipt reports effective model {effective_model!r}, not requested {model!r}")
    if reasoning_effort is not None:
        effective_effort = selection.get("reasoningEffort")
        if not isinstance(effective_effort, str) or effective_effort.lower() != reasoning_effort:
            raise ValueError(
                f"Receipt reports effective reasoning effort {effective_effort!r}, not requested {reasoning_effort!r}")


def receipt_result(path, session=None, model=None, reasoning_effort=None):
    receipt = read_json(path)
    if session is not None and receipt.get("sessionId") != session:
        raise ValueError("Existing receipt belongs to another session; do not reuse this ID")
    check_requested_selection(receipt, model, reasoning_effort)
    check_effective_selection(receipt, model, reasoning_effort)
    emit(receipt)
    if receipt.get("ok") is True and receipt.get("accepted") is True:
        print("Accepted, not completed. Do not resend this instruction.")
        return 0
    print("Receipt did not confirm acceptance. Do not retry blindly.", file=sys.stderr)
    return 1


def task_receipt_result(path, workspace, title, text, model=None, reasoning_effort=None):
    receipt = read_json(path)
    expected_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if (receipt.get("kind") != "task"
            or receipt.get("workspacePath") != workspace
            or receipt.get("textSha256") != expected_hash):
        raise ValueError("Existing receipt belongs to a different task; use a new ID")
    if title is not None and receipt.get("title") not in (None, title):
        raise ValueError("Existing receipt belongs to a different title; use a new ID")
    check_requested_selection(receipt, model, reasoning_effort)
    check_effective_selection(receipt, model, reasoning_effort)
    emit(receipt)
    if receipt.get("ok") is True and receipt.get("accepted") is True:
        print(f"Task accepted in session {receipt.get('sessionId')}; not completed. Do not resend this instruction.")
        return 0
    print("Receipt did not confirm acceptance. Do not retry blindly.", file=sys.stderr)
    return 1


def read_index(directory):
    index = read_json(directory / "sessions.json")
    items = index.get("items")
    if not isinstance(items, list) or not isinstance(index.get("count"), int):
        raise ValueError("Invalid sessions index; consult the host maintainer")
    return index, [x for x in items if isinstance(x, dict) and x.get("origin") not in ("subagent", "side")]


def wait_receipt(directory, request_id, session, timeout, verify=None):
    hot_receipt = directory / "receipts" / f"{request_id}.json"
    archived_receipt = None
    if not hot_receipt.exists():
        archived_receipt = find_receipt(directory, request_id)
    deadline = time.monotonic() + timeout
    while True:
        receipt = hot_receipt if hot_receipt.exists() else archived_receipt
        if receipt is not None and receipt.exists():
            return verify(receipt) if verify is not None else receipt_result(receipt, session)
        if time.monotonic() >= deadline:
            emit({"state": "awaiting-receipt", "id": request_id,
                  "pendingFileExists": (directory / f"{request_id}.json").exists(),
                  "receiptPath": str(hot_receipt),
                  "note": "May be pending or already consumed. Check this ID; do not repost or change ID."})
            return 2
        time.sleep(min(0.25, max(0, deadline - time.monotonic())))


def find_receipt(directory, request_id):
    """Find a consumed request's receipt in the hot directory or the archive."""
    hot = directory / "receipts" / f"{request_id}.json"
    if hot.exists():
        return hot
    archive = directory / "archive"
    if not archive.is_dir():
        return None
    target = f"{request_id}.json"
    try:
        for path in sorted(archive.rglob(target)):
            if path.is_file():
                return path
    except OSError:
        return None
    return None


def publish(request, directory):
    target = directory / f"{request['id']}.json"
    if target.exists():
        if read_json(target) != request:
            raise ValueError("ID already has a different pending request; refusing overwrite")
        return False
    fd, name = tempfile.mkstemp(dir=directory, prefix=".codex-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(json.dumps(request, ensure_ascii=False, indent=2) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(name, target)  # Atomic complete-file publication, never overwrite.
        except FileExistsError:
            if read_json(target) != request:
                raise ValueError("Concurrent request with different content; refusing overwrite")
            return False
        return True
    finally:
        Path(name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["list", "send", "task", "status"])
    parser.add_argument("--dir", type=Path, default=Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh") / "inbox")
    parser.add_argument("--session", type=identifier)
    parser.add_argument("--id", type=identifier)
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--title")
    parser.add_argument("--text-file", type=Path)
    parser.add_argument("--model", help="Optional DSH model id or provider/model for the target Session")
    parser.add_argument("--reasoning-effort",
                        help="Optional reasoning effort supported by the model (DSH DeepSeek: off, low, high, max)")
    parser.add_argument("--timeout", type=float, default=30)
    args = parser.parse_args()
    if not 0 <= args.timeout <= 60:
        parser.error("timeout must be between 0 and 60 seconds")
    model = None
    if args.model is not None:
        model = args.model.strip()
        if not model:
            parser.error("--model must not be blank")
        if len(model) > 200 or any(ch.isspace() or ord(ch) < 32 for ch in model):
            parser.error("--model must not contain whitespace or control characters")
    reasoning_effort = None
    if args.reasoning_effort is not None:
        reasoning_effort = args.reasoning_effort.strip().lower()
        if not REASONING_EFFORT.fullmatch(reasoning_effort):
            parser.error("--reasoning-effort must be a non-empty effort id such as low")
    selection_requested = model is not None or reasoning_effort is not None
    directory = args.dir.expanduser().resolve()
    try:
        if args.command == "list":
            index, items = read_index(directory)
            emit({"generatedAt": index.get("generatedAt"), "count": len(items), "items": items})
            return 0 if items else 2
        if not args.id:
            parser.error("--id is required; keep it stable for this logical instruction")
        if args.command == "status":
            return wait_receipt(directory, args.id, args.session, args.timeout)
        if args.command == "task":
            if not args.workspace or not args.text_file:
                parser.error("task requires --workspace and --text-file")
            if args.session:
                parser.error("task creates its own session; omit --session")
            text = args.text_file.read_text(encoding="utf-8")
            if not text.strip() or len(text.encode("utf-8")) > 200000:
                parser.error("text must be nonblank and at most 200000 UTF-8 bytes")
            workspace_path = args.workspace.expanduser().resolve(strict=True)
            if not workspace_path.is_dir():
                raise ValueError(f"Workspace is not a directory: {workspace_path}")
            workspace = str(workspace_path)
            title = args.title.strip() if args.title is not None else None
            if args.title is not None and not title:
                parser.error("--title must not be blank when provided")
            if title is not None and len(title) > 500:
                parser.error("--title must be at most 500 characters")
            verify = lambda path: task_receipt_result(path, workspace, title, text, model, reasoning_effort)
            existing = find_receipt(directory, args.id)
            if existing is not None:
                return verify(existing)
            index, _items = read_index(directory)
            capabilities = index.get("capabilities") or []
            if "task" not in capabilities:
                emit({"state": "unsupported-host",
                      "note": "Installed DSH bridge plugin does not advertise task creation; update the plugin or use the direct-host flow."})
                return 2
            if selection_requested and "modelSelection" not in capabilities:
                emit({"state": "unsupported-host", "id": args.id,
                      "note": "Installed DSH bridge plugin does not advertise per-session modelSelection; update the plugin or omit --model/--reasoning-effort."})
                return 2
            request = {"kind": "task", "workspace": workspace, "text": text, "mode": "queue",
                       "id": args.id, "from": "codex"}
            if title is not None:
                request["title"] = title
            if model is not None:
                request["model"] = model
            if reasoning_effort is not None:
                request["reasoningEffort"] = reasoning_effort
            created = publish(request, directory)
            emit({"state": "request-written" if created else "existing-request-reused", "id": args.id,
                  "workspace": workspace, "title": title, "mode": "queue",
                  **({"model": model} if model is not None else {}),
                  **({"reasoningEffort": reasoning_effort} if reasoning_effort is not None else {})})
            return wait_receipt(directory, args.id, None, args.timeout, verify=verify)
        if not args.session or not args.text_file:
            parser.error("send requires --session and --text-file")
        text = args.text_file.read_text(encoding="utf-8")
        if not text.strip() or len(text.encode("utf-8")) > 200000:
            parser.error("text must be nonblank and at most 200000 UTF-8 bytes")
        existing = find_receipt(directory, args.id)
        if existing is not None:
            return receipt_result(existing, args.session, model, reasoning_effort)
        index, items = read_index(directory)
        if index["count"] <= 0:
            emit({"state": "not-ready", "note": "No host sessions. No request written."})
            return 2
        if not any(x.get("sessionId") == args.session for x in items):
            raise ValueError("Target session absent from host index; confirm identity before sending")
        if selection_requested and "modelSelection" not in (index.get("capabilities") or []):
            emit({"state": "unsupported-host", "id": args.id,
                  "note": "Installed DSH bridge plugin does not advertise per-session modelSelection; update the plugin or omit --model/--reasoning-effort."})
            return 2
        request = {"sessionId": args.session, "text": text, "mode": "queue", "id": args.id, "from": "codex"}
        if model is not None:
            request["model"] = model
        if reasoning_effort is not None:
            request["reasoningEffort"] = reasoning_effort
        created = publish(request, directory)
        emit({"state": "request-written" if created else "existing-request-reused", "id": args.id,
              "sessionId": args.session, "mode": "queue",
              **({"model": model} if model is not None else {}),
              **({"reasoningEffort": reasoning_effort} if reasoning_effort is not None else {})})
        verify = lambda path: receipt_result(path, args.session, model, reasoning_effort)
        return wait_receipt(directory, args.id, args.session, args.timeout, verify=verify)
    except FileNotFoundError as error:
        emit({"state": "unavailable", "message": str(error), "note": "Do not loop or blindly repost."})
        return 2
    except (OSError, ValueError, TypeError, KeyError) as error:
        emit({"state": "error", "message": str(error)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
