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
