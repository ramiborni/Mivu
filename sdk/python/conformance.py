"""Protocol v1 conformance program for the Python client. See sdk/README.md."""

import json
import os

from mivu import MivuClient, MivuClientError


def env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"{name} is required.")
    return value


def rejects(action) -> bool:
    try:
        action()
    except MivuClientError:
        return False
    except ValueError:
        return True
    return False


def failure(action) -> dict:
    try:
        action()
    except MivuClientError as error:
        return {"status": error.status, "code": error.code}
    raise AssertionError("The request unexpectedly succeeded.")


workspace = env("MIVU_SDK_WORKSPACE")
client = MivuClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_TOKEN"))
workflow = client.run(workspace, {"mode": "workflow", "tool": env("MIVU_SDK_TOOL"), "args": json.loads(env("MIVU_SDK_ARGS"))})
reviewer = MivuClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_REVIEWER_TOKEN"))
approve_id = env("MIVU_SDK_APPROVE_ACTION")
reject_id = env("MIVU_SDK_REJECT_ACTION")
actions = {
    "pending": [action["id"] for action in client.actions(workspace, "pending")],
    "shown": client.action(workspace, approve_id),
    "approved": client.approve_action(workspace, approve_id, "Approved by the SDK."),
    "rejected": client.reject_action(workspace, reject_id),
    "conflict": failure(lambda: client.approve_action(workspace, reject_id)),
    "reconciled": reviewer.reconcile_action(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done"),
}
native = client.run(workspace, {"mode": "native", "question": env("MIVU_SDK_QUESTION")})
print(json.dumps({
    "health": client.health(),
    "capabilities": client.capabilities(),
    "rejected": {
        "origin": rejects(lambda: MivuClient("http://example.com", "token")),
        "token": rejects(lambda: MivuClient(env("MIVU_SDK_ORIGIN"), "bad token")),
        "workspace": rejects(lambda: client.runs("../x")),
    },
    "denied": failure(lambda: client.runs(env("MIVU_SDK_OTHER_WORKSPACE"))),
    "invalid": failure(lambda: client.automation(workspace, "approve")),
    "workflow": workflow,
    "native": native,
    "runs": [run["id"] for run in client.runs(workspace)],
    "automations": client.automation(workspace, "list"),
    "actions": actions,
}))
