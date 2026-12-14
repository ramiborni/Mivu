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
    "rejected": client.reject_action(workspace, reject_id, "Mention the caller.",
                                     suggested_body={"text": "Customer called about ord-100."}),
    "conflict": failure(lambda: client.approve_action(workspace, reject_id)),
    "judged": failure(lambda: client.reject_action(workspace, reject_id, judge=True)),
    "reconciled": reviewer.reconcile_action(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done"),
}
corrected = client.correct_run(workspace, workflow["id"], "Mention the carrier.", False)
rejection = next(item for item in client.corrections(workspace) if item["actionId"] == reject_id)
learning = {
    "corrected": corrected,
    "corrections": [item["id"] for item in client.corrections(workspace)],
    "shown": client.correction(workspace, corrected["id"]),
    "drafts": client.correction_drafts(workspace, corrected["id"]),
    "rejection": rejection,
    "suggest": failure(lambda: client.suggest_correction(workspace, rejection["id"])),
    "draft": failure(lambda: client.draft_correction(workspace, rejection["id"])),
    "health": client.skill_health(workspace),
    "highlight": failure(lambda: reviewer.resolve_highlight(workspace, "missing", "h1", "keep")),
}
name = env("MIVU_SDK_DESTINATION")
hook = "https://hooks.example.com/mivu"
added = reviewer.add_destination(workspace, name, hook, ["notification.approved", "action.waiting"])
exists = failure(lambda: reviewer.add_destination(workspace, name, hook))
listed = [item["name"] for item in reviewer.destinations(workspace)]
rotated = reviewer.rotate_destination(workspace, name)
proposed = client.propose_automation(workspace, "What is the status of order ord-100? every 60 minutes", ["noteCreate"])
automation = {
    "proposed": proposed,
    "routed": client.route_automation(workspace, proposed["id"], name),
    "allowed": reviewer.allow_automation(workspace, proposed["id"], ["noteCreate"]),
    "notActive": failure(lambda: client.run_automation(workspace, proposed["id"])),
    "activated": reviewer.automation(workspace, "activate", proposed["id"]),
    "notPaused": failure(lambda: reviewer.automation(workspace, "resume", proposed["id"])),
    "ran": client.run_automation(workspace, proposed["id"]),
    "listed": next(item for item in client.automation(workspace, "list") if item["id"] == proposed["id"]),
}
destinations = {"added": added, "exists": exists, "listed": listed, "rotated": rotated,
                "removed": reviewer.remove_destination(workspace, name)}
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
    "learning": learning,
    "automation": automation,
    "destinations": destinations,
}))
