"""Client for the Mivu v1 runtime API."""

import json
import re
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

__all__ = ["MivuClient", "MivuClientError"]

_UNSET = object()


class MivuClientError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code


class _DenyRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class MivuClient:
    def __init__(self, origin: str, token: str):
        url = urlsplit(origin)
        # Accessing port also validates its syntax and range.
        port = url.port
        loopback = url.scheme == "http" and url.hostname in {"127.0.0.1", "localhost", "::1"}
        if (
            (not loopback and url.scheme != "https")
            or not url.hostname
            or url.username is not None
            or url.password is not None
            or url.path not in {"", "/"}
            or "?" in origin
            or "#" in origin
            or port == 0
        ):
            raise ValueError("Use an HTTPS origin or a loopback HTTP origin.")
        if not re.fullmatch(r"[!-~]+", token):
            raise ValueError("Supply a workspace bearer token without whitespace.")
        self._origin = f"{url.scheme}://{url.netloc}"
        self._token = token
        self._opener = build_opener(_DenyRedirect)

    def health(self) -> dict:
        return self._request("/v1/health", authenticated=False)

    def capabilities(self) -> dict:
        return self._request("/v1/capabilities", authenticated=False)

    def run(self, workspace: str, request: dict) -> dict:
        return self._request(self._workspace_path(workspace, "runs"), request)

    def runs(self, workspace: str) -> list:
        return self._request(self._workspace_path(workspace, "runs"))

    def automation(self, workspace: str, action: str, value: str | None = None):
        request = {"action": action}
        if value is not None:
            request["input"] = value
        return self._request(self._workspace_path(workspace, "automation"), request)

    def actions(self, workspace: str, state: str | None = None) -> list:
        query = "" if state is None else "?state=" + quote(state, safe="")
        return self._request(self._workspace_path(workspace, "actions") + query)

    def action(self, workspace: str, action_id: str) -> dict:
        return self._request(self._action_path(workspace, action_id))

    def approve_action(self, workspace: str, action_id: str, note: str | None = None) -> dict:
        return self._request(self._action_path(workspace, action_id) + "/approve", {} if note is None else {"note": note})

    def reject_action(self, workspace: str, action_id: str, note: str | None = None, *,
                      suggested_body=_UNSET, draft: bool | None = None, judge: bool | None = None) -> dict:
        """A note or suggested_body records a correction; draft=True also drafts a skill from it at once.
        judge=True (needs a note, no suggested_body) makes the note the rubric for the write's content."""
        request = {} if note is None else {"note": note}
        if suggested_body is not _UNSET:
            request["suggestedBody"] = suggested_body
        if draft is not None:
            request["draft"] = draft
        if judge is not None:
            request["judge"] = judge
        return self._request(self._action_path(workspace, action_id) + "/reject", request)

    def reconcile_action(self, workspace: str, action_id: str, outcome: str, check: str | None = None) -> dict:
        request = {"outcome": outcome}
        if check is not None:
            request["check"] = check
        return self._request(self._action_path(workspace, action_id) + "/reconcile", request)

    def propose_automation(self, workspace: str, value: str, writes: list | None = None):
        request = {"action": "propose", "input": value}
        if writes is not None:
            request["writes"] = writes
        return self._request(self._workspace_path(workspace, "automation"), request)

    def allow_automation(self, workspace: str, automation_id: str, writes: list):
        return self._request(self._workspace_path(workspace, "automation"),
                             {"action": "allow", "input": automation_id, "writes": writes})

    def route_automation(self, workspace: str, automation_id: str, destination: str | None):
        """Proposes where notifications go; None means the local fixture. Applies when a reviewer activates."""
        return self._request(self._workspace_path(workspace, "automation"),
                             {"action": "route", "input": automation_id, "destination": destination})

    def run_automation(self, workspace: str, automation_id: str):
        """Runs one job of an active schedule now; refused with automation_not_active when it is a draft or paused."""
        return self._request(self._workspace_path(workspace, "automation"), {"action": "run", "input": automation_id})

    def correct_run(self, workspace: str, run_id: str, correction: str, draft: bool | None = None) -> dict:
        request = {"correction": correction}
        if draft is not None:
            request["draft"] = draft
        return self._request(self._workspace_path(workspace, "runs") + "/" + quote(run_id, safe="") + "/correct", request)

    def corrections(self, workspace: str) -> list:
        return self._request(self._workspace_path(workspace, "corrections"))

    def correction(self, workspace: str, correction_id: str) -> dict:
        return self._request(self._correction_path(workspace, correction_id))

    def suggest_correction(self, workspace: str, correction_id: str) -> dict:
        return self._request(self._correction_path(workspace, correction_id) + "/suggest", {})

    def draft_correction(self, workspace: str, correction_id: str, accept: list | None = None, with_: list | None = None) -> dict:
        """with_ names other corrections on the same skill revision to draft from together."""
        request = {}
        if accept is not None:
            request["accept"] = accept
        if with_ is not None:
            request["with"] = with_
        return self._request(self._correction_path(workspace, correction_id) + "/draft", request)

    def correction_to_fact(self, workspace: str, correction_id: str, scope: str, text: str) -> dict:
        """Turns a correction into a fact; returns {"correction", "fact"}. A workspace fact needs a reviewer."""
        return self._request(self._correction_path(workspace, correction_id) + "/fact", {"scope": scope, "text": text})

    def correction_drafts(self, workspace: str, correction_id: str) -> list:
        return self._request(self._correction_path(workspace, correction_id) + "/drafts")

    def skill_health(self, workspace: str) -> list:
        return self._request(self._workspace_path(workspace, "skills") + "/health")

    def resolve_highlight(self, workspace: str, proposal_id: str, highlight_id: str, decision: str) -> dict:
        path = self._workspace_path(workspace, "skills") + "/" + quote(proposal_id, safe="") + "/highlights/" + quote(highlight_id, safe="")
        return self._request(path, {"decision": decision})

    def memory(self, workspace: str, scope: str | None = None, user: str | None = None, state: str | None = None) -> list:
        """Facts the caller may see, newest first; by default proposed and confirmed ones."""
        query = urlencode({key: value for key, value in (("scope", scope), ("user", user), ("state", state)) if value is not None})
        return self._request(self._workspace_path(workspace, "memory") + ("?" + query if query else ""))

    def add_fact(self, workspace: str, scope: str, text: str, user: str | None = None) -> dict:
        request = {"scope": scope, "text": text}
        if user is not None:
            request["user"] = user
        return self._request(self._workspace_path(workspace, "memory"), request)

    def fact(self, workspace: str, fact_id: str) -> dict:
        """One fact with its history."""
        return self._request(self._fact_path(workspace, fact_id))

    def confirm_fact(self, workspace: str, fact_id: str) -> dict:
        return self._request(self._fact_path(workspace, fact_id) + "/confirm", {})

    def reject_fact(self, workspace: str, fact_id: str) -> dict:
        return self._request(self._fact_path(workspace, fact_id) + "/reject", {})

    def remove_fact(self, workspace: str, fact_id: str) -> dict:
        return self._request(self._fact_path(workspace, fact_id) + "/remove", {})

    def edit_fact(self, workspace: str, fact_id: str, text: str) -> dict:
        return self._request(self._fact_path(workspace, fact_id) + "/edit", {"text": text})

    def resolve_fact_highlight(self, workspace: str, fact_id: str, highlight_id: str, decision: str) -> dict:
        return self._request(self._fact_path(workspace, fact_id) + "/highlights/" + quote(highlight_id, safe=""), {"decision": decision})

    def erase_user_facts(self, workspace: str, user_id: str) -> dict:
        """Erases every fact about a user, history included. The user or a reviewer."""
        return self._request(self._workspace_path(workspace, "memory") + "/users/" + quote(user_id, safe=""), method="DELETE")

    def draft_threshold(self, workspace: str) -> dict:
        return self._request(self._workspace_path(workspace, "skills") + "/threshold")

    def set_draft_threshold(self, workspace: str, threshold: int) -> dict:
        """A whole number from 0 (off) to 20. Reviewer."""
        return self._request(self._workspace_path(workspace, "skills") + "/threshold", {"threshold": threshold})

    def drafting_jobs(self, workspace: str) -> list:
        return self._request(self._workspace_path(workspace, "drafting-jobs"))

    def destinations(self, workspace: str) -> list:
        return self._request(self._workspace_path(workspace, "destinations"))

    def add_destination(self, workspace: str, name: str, url: str, events: list | None = None,
                        allow_private: bool | None = None) -> dict:
        """The reply carries the signing secret; it is shown only here and on rotate."""
        request = {"name": name, "url": url}
        if events is not None:
            request["events"] = events
        if allow_private is not None:
            request["allowPrivate"] = allow_private
        return self._request(self._workspace_path(workspace, "destinations"), request)

    def remove_destination(self, workspace: str, name: str) -> dict:
        return self._request(self._destination_path(workspace, name), method="DELETE")

    def rotate_destination(self, workspace: str, name: str) -> dict:
        return self._request(self._destination_path(workspace, name) + "/rotate", {})

    def _correction_path(self, workspace: str, correction_id: str) -> str:
        return self._workspace_path(workspace, "corrections") + "/" + quote(correction_id, safe="")

    def _fact_path(self, workspace: str, fact_id: str) -> str:
        return self._workspace_path(workspace, "memory") + "/" + quote(fact_id, safe="")

    def _destination_path(self, workspace: str, name: str) -> str:
        return self._workspace_path(workspace, "destinations") + "/" + quote(name, safe="")

    def _action_path(self, workspace: str, action_id: str) -> str:
        return self._workspace_path(workspace, "actions") + "/" + quote(action_id, safe="")

    @staticmethod
    def _workspace_path(workspace: str, resource: str) -> str:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", workspace):
            raise ValueError("Invalid Mivu workspace ID.")
        return f"/v1/workspaces/{workspace}/{resource}"

    def _request(self, path: str, request: dict | None = None, *, authenticated: bool = True, method: str | None = None):
        headers = {"Accept": "application/json"}
        if authenticated:
            headers["Authorization"] = f"Bearer {self._token}"
        body = None
        if request is not None:
            body = json.dumps(request).encode("utf-8")
            headers["Content-Type"] = "application/json"

        message = Request(self._origin + path, data=body, headers=headers, method=method)
        try:
            response = self._opener.open(message, timeout=90)
        except HTTPError as error:
            with error:
                result = self._read_json(error)
            if not isinstance(result, dict):
                result = {}
            raise MivuClientError(
                error.code,
                result.get("error", "request_failed"),
                result.get("message", "Mivu request failed."),
            ) from None
        with response:
            return self._read_json(response)

    @staticmethod
    def _read_json(response):
        try:
            return json.load(response)
        except (UnicodeError, ValueError):
            raise MivuClientError(response.status, "invalid_response", "Mivu returned invalid JSON.") from None
