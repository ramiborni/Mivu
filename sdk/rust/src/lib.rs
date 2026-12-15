//! Client for the Mivu v1 runtime API. See `sdk/README.md` for the protocol.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

/// Errors from the client.
#[derive(Debug)]
pub enum Error {
    /// The origin, token, or workspace was rejected before any request was sent.
    InvalidInput(&'static str),
    /// The server answered with an error, or with something that was not JSON.
    Mivu {
        status: u16,
        code: String,
        message: String,
    },
    /// The request could not be completed.
    Transport(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::InvalidInput(message) => write!(f, "mivu: {message}"),
            Error::Mivu {
                status,
                code,
                message,
            } => write!(f, "mivu: {code} ({status}): {message}"),
            Error::Transport(message) => write!(f, "mivu: {message}"),
        }
    }
}

impl std::error::Error for Error {}

/// One of [`RunRequest::workflow`], [`RunRequest::native`] or [`RunRequest::external`].
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum RunRequest {
    Workflow {
        tool: String,
        args: BTreeMap<String, String>,
    },
    Native {
        question: String,
    },
    External {
        question: String,
    },
}

impl RunRequest {
    /// Calls one approved tool with string arguments.
    pub fn workflow(tool: impl Into<String>, args: BTreeMap<String, String>) -> Self {
        RunRequest::Workflow {
            tool: tool.into(),
            args,
        }
    }
    /// Runs Mivu's agent with the workspace's promoted skills.
    pub fn native(question: impl Into<String>) -> Self {
        RunRequest::Native {
            question: question.into(),
        }
    }
    /// Hands the question to the server's configured external agent.
    pub fn external(question: impl Into<String>) -> Self {
        RunRequest::External {
            question: question.into(),
        }
    }
}

/// One tool call made during a native run.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStep {
    pub tool: String,
    #[serde(default)]
    pub args: BTreeMap<String, Value>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

/// The server's record of one run.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTrace {
    pub id: String,
    pub workspace: String,
    pub actor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<RunStep>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

/// The unauthenticated liveness response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Health {
    pub status: String,
    pub version: u32,
}

/// The protocol version and accepted run modes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Capabilities {
    pub version: u32,
    pub modes: Vec<String>,
    pub automation: bool,
    #[serde(default)]
    pub actions: bool,
    #[serde(default)]
    pub corrections: bool,
    #[serde(default, rename = "skillDrafting")]
    pub skill_drafting: bool,
    #[serde(default, rename = "skillHighlights")]
    pub skill_highlights: bool,
    #[serde(default, rename = "automationWrites")]
    pub automation_writes: bool,
    #[serde(default, rename = "automationLimits")]
    pub automation_limits: bool,
    #[serde(default)]
    pub destinations: bool,
    #[serde(default, rename = "automationRunNow")]
    pub automation_run_now: bool,
    #[serde(default)]
    pub memory: bool,
    #[serde(default, rename = "autoDrafting")]
    pub auto_drafting: bool,
}

/// Talks to one Mivu server with one workspace bearer token.
pub struct Client {
    origin: String,
    token: String,
    agent: ureq::Agent,
}

impl Client {
    /// Accepts an HTTPS origin, or an HTTP origin on a loopback address.
    pub fn new(origin: &str, token: &str) -> Result<Self, Error> {
        let bad_origin = Error::InvalidInput("use an HTTPS origin or a loopback HTTP origin");
        let url = url::Url::parse(origin)
            .map_err(|_| Error::InvalidInput("use an HTTPS origin or a loopback HTTP origin"))?;
        let host = url.host_str().unwrap_or("");
        let loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]");
        if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
            || host.is_empty()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || origin.contains('?')
            || origin.contains('#')
        {
            return Err(bad_origin);
        }
        if token.is_empty() || !token.bytes().all(|b| (b'!'..=b'~').contains(&b)) {
            return Err(Error::InvalidInput(
                "supply a workspace bearer token without whitespace",
            ));
        }
        let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout(Duration::from_secs(90))
            .build();
        Ok(Client {
            origin: format!("{}://{}{}", url.scheme(), host, port),
            token: token.to_owned(),
            agent,
        })
    }

    /// Reports whether the server is up. Sends no credential.
    pub fn health(&self) -> Result<Health, Error> {
        self.request("GET", "/v1/health", None, false)
    }

    /// Reports the protocol version and accepted run modes. Sends no credential.
    pub fn capabilities(&self) -> Result<Capabilities, Error> {
        self.request("GET", "/v1/capabilities", None, false)
    }

    /// Starts a run in the workspace and waits for its trace.
    pub fn run(&self, workspace: &str, request: &RunRequest) -> Result<RunTrace, Error> {
        let body = serde_json::to_value(request).map_err(|e| Error::Transport(e.to_string()))?;
        self.request(
            "POST",
            &workspace_path(workspace, "runs")?,
            Some(body),
            true,
        )
    }

    /// Lists the workspace's run traces.
    pub fn runs(&self, workspace: &str) -> Result<Vec<RunTrace>, Error> {
        self.request("GET", &workspace_path(workspace, "runs")?, None, true)
    }

    /// Performs an automation action. Pass `None` as input for `list`, `jobs` and `tick`.
    pub fn automation(
        &self,
        workspace: &str,
        action: &str,
        input: Option<&str>,
    ) -> Result<Value, Error> {
        let mut body = json!({ "action": action });
        if let Some(input) = input {
            body["input"] = Value::from(input);
        }
        self.request(
            "POST",
            &workspace_path(workspace, "automation")?,
            Some(body),
            true,
        )
    }

    /// Lists the workspace's pending actions, optionally only those in one state.
    pub fn actions(&self, workspace: &str, state: Option<&str>) -> Result<Vec<Value>, Error> {
        let mut path = workspace_path(workspace, "actions")?;
        if let Some(state) = state {
            path = format!("{path}?state={}", encode(state));
        }
        self.request("GET", &path, None, true)
    }

    /// Shows one pending action.
    pub fn action(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        self.request("GET", &action_path(workspace, id)?, None, true)
    }

    /// Approves a pending action, which sends its request.
    pub fn approve_action(
        &self,
        workspace: &str,
        id: &str,
        note: Option<&str>,
    ) -> Result<Value, Error> {
        self.decide(workspace, id, "approve", note)
    }

    /// Rejects a pending action.
    pub fn reject_action(
        &self,
        workspace: &str,
        id: &str,
        note: Option<&str>,
    ) -> Result<Value, Error> {
        self.decide(workspace, id, "reject", note)
    }

    /// Rules an uncertain action `done` or `not_done`, optionally after a read check.
    pub fn reconcile_action(
        &self,
        workspace: &str,
        id: &str,
        outcome: &str,
        check: Option<&str>,
    ) -> Result<Value, Error> {
        let mut body = json!({ "outcome": outcome });
        if let Some(check) = check {
            body["check"] = Value::from(check);
        }
        let path = format!("{}/reconcile", action_path(workspace, id)?);
        self.request("POST", &path, Some(body), true)
    }

    /// Rejects a pending action with a note, a corrected body and the draft flag, which records a correction.
    pub fn reject_action_with(
        &self,
        workspace: &str,
        id: &str,
        note: Option<&str>,
        suggested_body: Option<Value>,
        draft: bool,
    ) -> Result<Value, Error> {
        let mut body = json!({});
        if let Some(note) = note {
            body["note"] = Value::from(note);
        }
        if let Some(suggested_body) = suggested_body {
            body["suggestedBody"] = suggested_body;
        }
        if draft {
            body["draft"] = Value::from(true);
        }
        let path = format!("{}/reject", action_path(workspace, id)?);
        self.request("POST", &path, Some(body), true)
    }

    /// Rejects a pending action with the judge flag: the note becomes the rubric for the write's content.
    pub fn reject_action_judged(
        &self,
        workspace: &str,
        id: &str,
        note: &str,
    ) -> Result<Value, Error> {
        let body = json!({ "note": note, "judge": true });
        let path = format!("{}/reject", action_path(workspace, id)?);
        self.request("POST", &path, Some(body), true)
    }

    /// Runs one job of an active schedule now, for its owner or a reviewer.
    /// A draft or paused schedule is refused with `automation_not_active`.
    pub fn run_automation(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        let body = json!({ "action": "run", "input": id });
        self.request(
            "POST",
            &workspace_path(workspace, "automation")?,
            Some(body),
            true,
        )
    }

    /// Proposes `<question> every <n> minutes` with the writes it may propose.
    pub fn propose_automation(
        &self,
        workspace: &str,
        input: &str,
        writes: Option<&[&str]>,
    ) -> Result<Value, Error> {
        let mut body = json!({ "action": "propose", "input": input });
        if let Some(writes) = writes {
            body["writes"] = json!(writes);
        }
        self.request(
            "POST",
            &workspace_path(workspace, "automation")?,
            Some(body),
            true,
        )
    }

    /// Replaces a schedule's write allowlist; it returns to draft until a reviewer activates it.
    pub fn allow_automation(
        &self,
        workspace: &str,
        id: &str,
        writes: &[&str],
    ) -> Result<Value, Error> {
        let body = json!({ "action": "allow", "input": id, "writes": writes });
        self.request(
            "POST",
            &workspace_path(workspace, "automation")?,
            Some(body),
            true,
        )
    }

    /// Proposes a schedule's destination; `None` means the local fixture. It applies when a reviewer activates.
    pub fn route_automation(
        &self,
        workspace: &str,
        id: &str,
        destination: Option<&str>,
    ) -> Result<Value, Error> {
        let body = json!({ "action": "route", "input": id, "destination": destination });
        self.request(
            "POST",
            &workspace_path(workspace, "automation")?,
            Some(body),
            true,
        )
    }

    /// Records "correct this" on a run. Unless `draft` is `Some(false)`, the server also drafts a skill.
    pub fn correct_run(
        &self,
        workspace: &str,
        run_id: &str,
        correction: &str,
        draft: Option<bool>,
    ) -> Result<Value, Error> {
        let mut body = json!({ "correction": correction });
        if let Some(draft) = draft {
            body["draft"] = Value::from(draft);
        }
        let path = format!("{}/correct", sub_path(workspace, "runs", run_id)?);
        self.request("POST", &path, Some(body), true)
    }

    /// Lists the workspace's corrections.
    pub fn corrections(&self, workspace: &str) -> Result<Vec<Value>, Error> {
        self.request(
            "GET",
            &workspace_path(workspace, "corrections")?,
            None,
            true,
        )
    }

    /// Shows one correction.
    pub fn correction(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        self.request("GET", &sub_path(workspace, "corrections", id)?, None, true)
    }

    /// Suggests variations of a correction's case.
    pub fn suggest_correction(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        let path = format!("{}/suggest", sub_path(workspace, "corrections", id)?);
        self.request("POST", &path, Some(json!({})), true)
    }

    /// Drafts a skill from a correction, keeping the accepted variation IDs.
    pub fn draft_correction(&self, workspace: &str, id: &str, accept: Option<&[&str]>) -> Result<Value, Error> {
        self.draft_correction_with(workspace, id, accept, None)
    }

    /// Like `draft_correction`; `with` names other corrections on the same skill revision to draft
    /// from together.
    pub fn draft_correction_with(
        &self,
        workspace: &str,
        id: &str,
        accept: Option<&[&str]>,
        with: Option<&[&str]>,
    ) -> Result<Value, Error> {
        let mut body = json!({});
        if let Some(accept) = accept {
            body["accept"] = json!(accept);
        }
        if let Some(with) = with {
            body["with"] = json!(with);
        }
        let path = format!("{}/draft", sub_path(workspace, "corrections", id)?);
        self.request("POST", &path, Some(body), true)
    }

    /// Turns a correction into a fact: a user fact about the run's requester, or (reviewers) a workspace fact.
    pub fn correction_to_fact(
        &self,
        workspace: &str,
        id: &str,
        scope: &str,
        text: &str,
    ) -> Result<Value, Error> {
        let path = format!("{}/fact", sub_path(workspace, "corrections", id)?);
        let body = json!({ "scope": scope, "text": text });
        self.request("POST", &path, Some(body), true)
    }

    /// Lists the facts the caller may see, newest first; by default proposed and confirmed ones.
    pub fn memory(
        &self,
        workspace: &str,
        scope: Option<&str>,
        user: Option<&str>,
        state: Option<&str>,
    ) -> Result<Vec<Value>, Error> {
        let query: Vec<String> = [("scope", scope), ("user", user), ("state", state)]
            .iter()
            .filter_map(|(key, value)| value.map(|value| format!("{key}={}", encode(value))))
            .collect();
        let mut path = workspace_path(workspace, "memory")?;
        if !query.is_empty() {
            path = format!("{path}?{}", query.join("&"));
        }
        self.request("GET", &path, None, true)
    }

    /// Adds a fact; it is confirmed at once when the caller may confirm it, otherwise proposed.
    pub fn add_fact(
        &self,
        workspace: &str,
        scope: &str,
        text: &str,
        user: Option<&str>,
    ) -> Result<Value, Error> {
        let mut body = json!({ "scope": scope, "text": text });
        if let Some(user) = user {
            body["user"] = Value::from(user);
        }
        self.request(
            "POST",
            &workspace_path(workspace, "memory")?,
            Some(body),
            true,
        )
    }

    /// Shows one fact with its history.
    pub fn fact(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        self.request("GET", &sub_path(workspace, "memory", id)?, None, true)
    }

    /// Confirms a proposed fact.
    pub fn confirm_fact(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        self.fact_verb(workspace, id, "confirm", json!({}))
    }

    /// Rejects a proposed fact.
    pub fn reject_fact(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        self.fact_verb(workspace, id, "reject", json!({}))
    }

    /// Removes a fact from use, keeping its history.
    pub fn remove_fact(&self, workspace: &str, id: &str) -> Result<Value, Error> {
        self.fact_verb(workspace, id, "remove", json!({}))
    }

    /// Changes a fact's text.
    pub fn edit_fact(&self, workspace: &str, id: &str, text: &str) -> Result<Value, Error> {
        self.fact_verb(workspace, id, "edit", json!({ "text": text }))
    }

    /// Keeps or removes a highlighted value on a proposed fact.
    pub fn resolve_fact_highlight(
        &self,
        workspace: &str,
        id: &str,
        highlight_id: &str,
        decision: &str,
    ) -> Result<Value, Error> {
        let verb = format!("highlights/{}", encode(highlight_id));
        self.fact_verb(workspace, id, &verb, json!({ "decision": decision }))
    }

    /// Erases every fact about a user, history included. The user or a reviewer.
    pub fn erase_user_facts(&self, workspace: &str, user_id: &str) -> Result<Value, Error> {
        let path = format!(
            "{}/users/{}",
            workspace_path(workspace, "memory")?,
            encode(user_id)
        );
        self.request("DELETE", &path, None, true)
    }

    /// Reads the workspace's automatic drafting threshold.
    pub fn draft_threshold(&self, workspace: &str) -> Result<Value, Error> {
        self.request(
            "GET",
            &workspace_path(workspace, "skills/threshold")?,
            None,
            true,
        )
    }

    /// Sets the drafting threshold: a whole number from 0 (off) to 20. Reviewers only.
    pub fn set_draft_threshold(&self, workspace: &str, threshold: u32) -> Result<Value, Error> {
        let body = json!({ "threshold": threshold });
        self.request(
            "POST",
            &workspace_path(workspace, "skills/threshold")?,
            Some(body),
            true,
        )
    }

    /// Lists the workspace's automatic drafting jobs.
    pub fn drafting_jobs(&self, workspace: &str) -> Result<Vec<Value>, Error> {
        self.request(
            "GET",
            &workspace_path(workspace, "drafting-jobs")?,
            None,
            true,
        )
    }

    /// Lists the drafts made from a correction.
    pub fn correction_drafts(&self, workspace: &str, id: &str) -> Result<Vec<Value>, Error> {
        let path = format!("{}/drafts", sub_path(workspace, "corrections", id)?);
        self.request("GET", &path, None, true)
    }

    /// Reports each promoted skill's recent corrections and rejections.
    pub fn skill_health(&self, workspace: &str) -> Result<Vec<Value>, Error> {
        self.request(
            "GET",
            &workspace_path(workspace, "skills/health")?,
            None,
            true,
        )
    }

    /// Keeps or removes a highlighted value on a skill proposal. Reviewers only.
    pub fn resolve_highlight(
        &self,
        workspace: &str,
        proposal_id: &str,
        highlight_id: &str,
        decision: &str,
    ) -> Result<Value, Error> {
        let path = format!(
            "{}/highlights/{}",
            sub_path(workspace, "skills", proposal_id)?,
            encode(highlight_id)
        );
        self.request("POST", &path, Some(json!({ "decision": decision })), true)
    }

    /// Lists the workspace's webhook destinations. Reviewers only.
    pub fn destinations(&self, workspace: &str) -> Result<Vec<Value>, Error> {
        self.request(
            "GET",
            &workspace_path(workspace, "destinations")?,
            None,
            true,
        )
    }

    /// Adds a webhook destination; the reply carries its signing secret.
    pub fn add_destination(
        &self,
        workspace: &str,
        name: &str,
        url: &str,
        events: Option<&[&str]>,
        allow_private: bool,
    ) -> Result<Value, Error> {
        let mut body = json!({ "name": name, "url": url });
        if let Some(events) = events {
            body["events"] = json!(events);
        }
        if allow_private {
            body["allowPrivate"] = Value::from(true);
        }
        self.request(
            "POST",
            &workspace_path(workspace, "destinations")?,
            Some(body),
            true,
        )
    }

    /// Removes a webhook destination.
    pub fn remove_destination(&self, workspace: &str, name: &str) -> Result<Value, Error> {
        self.request(
            "DELETE",
            &sub_path(workspace, "destinations", name)?,
            None,
            true,
        )
    }

    /// Replaces a destination's signing secret; the old one keeps signing for 24 hours.
    pub fn rotate_destination(&self, workspace: &str, name: &str) -> Result<Value, Error> {
        let path = format!("{}/rotate", sub_path(workspace, "destinations", name)?);
        self.request("POST", &path, Some(json!({})), true)
    }

    fn fact_verb(
        &self,
        workspace: &str,
        id: &str,
        verb: &str,
        body: Value,
    ) -> Result<Value, Error> {
        let path = format!("{}/{verb}", sub_path(workspace, "memory", id)?);
        self.request("POST", &path, Some(body), true)
    }

    fn decide(
        &self,
        workspace: &str,
        id: &str,
        verb: &str,
        note: Option<&str>,
    ) -> Result<Value, Error> {
        let mut body = json!({});
        if let Some(note) = note {
            body["note"] = Value::from(note);
        }
        let path = format!("{}/{verb}", action_path(workspace, id)?);
        self.request("POST", &path, Some(body), true)
    }

    fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        authenticated: bool,
    ) -> Result<T, Error> {
        let mut request = self
            .agent
            .request(method, &format!("{}{}", self.origin, path))
            .set("Accept", "application/json");
        if authenticated {
            request = request.set("Authorization", &format!("Bearer {}", self.token));
        }
        let outcome = match body {
            Some(body) => request.send_json(body),
            None => request.call(),
        };
        let response = match outcome {
            Ok(response) => response,
            Err(ureq::Error::Status(status, response)) => {
                let failure: Value = response.into_json().map_err(|_| invalid(status))?;
                let field = |name: &str, fallback: &str| {
                    failure
                        .get(name)
                        .and_then(Value::as_str)
                        .unwrap_or(fallback)
                        .to_owned()
                };
                return Err(Error::Mivu {
                    status,
                    code: field("error", "request_failed"),
                    message: field("message", "Mivu request failed."),
                });
            }
            Err(error) => return Err(Error::Transport(error.to_string())),
        };
        let status = response.status();
        if !(200..300).contains(&status) {
            return Err(Error::Mivu {
                status,
                code: "request_failed".into(),
                message: "Mivu did not answer the request.".into(),
            });
        }
        response.into_json().map_err(|_| invalid(status))
    }
}

fn invalid(status: u16) -> Error {
    Error::Mivu {
        status,
        code: "invalid_response".into(),
        message: "Mivu returned invalid JSON.".into(),
    }
}

fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn sub_path(workspace: &str, resource: &str, id: &str) -> Result<String, Error> {
    Ok(format!(
        "{}/{}",
        workspace_path(workspace, resource)?,
        encode(id)
    ))
}

fn action_path(workspace: &str, id: &str) -> Result<String, Error> {
    Ok(format!(
        "{}/{}",
        workspace_path(workspace, "actions")?,
        encode(id)
    ))
}

fn workspace_path(workspace: &str, resource: &str) -> Result<String, Error> {
    let bytes = workspace.as_bytes();
    let valid = !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-');
    if !valid {
        return Err(Error::InvalidInput("invalid workspace ID"));
    }
    Ok(format!("/v1/workspaces/{workspace}/{resource}"))
}
