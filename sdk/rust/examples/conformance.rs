//! Checks the Rust client against a live Mivu server. See sdk/README.md.

use mivu::{Client, Error, RunRequest};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn env(name: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| panic!("{name} is required"))
}

fn local<T>(outcome: Result<T, Error>) -> bool {
    matches!(outcome, Err(Error::InvalidInput(_)))
}

fn failure<T>(outcome: Result<T, Error>) -> Value {
    match outcome {
        Err(Error::Mivu { status, code, .. }) => json!({ "status": status, "code": code }),
        Err(other) => panic!("expected a Mivu error, got {other}"),
        Ok(_) => panic!("the request unexpectedly succeeded"),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let origin = env("MIVU_SDK_ORIGIN");
    let workspace = env("MIVU_SDK_WORKSPACE");
    let client = Client::new(&origin, &env("MIVU_SDK_TOKEN"))?;
    let args: BTreeMap<String, String> = serde_json::from_str(&env("MIVU_SDK_ARGS"))?;
    let workflow = client.run(
        &workspace,
        &RunRequest::workflow(env("MIVU_SDK_TOOL"), args),
    )?;
    let reviewer = Client::new(&origin, &env("MIVU_SDK_REVIEWER_TOKEN"))?;
    let (approve_id, reject_id) = (
        env("MIVU_SDK_APPROVE_ACTION"),
        env("MIVU_SDK_REJECT_ACTION"),
    );
    let pending: Vec<Value> = client
        .actions(&workspace, Some("pending"))?
        .into_iter()
        .map(|action| action["id"].clone())
        .collect();
    let actions = json!({
        "pending": pending,
        "shown": client.action(&workspace, &approve_id)?,
        "approved": client.approve_action(&workspace, &approve_id, Some("Approved by the SDK."))?,
        "rejected": client.reject_action(&workspace, &reject_id, None)?,
        "conflict": failure(client.approve_action(&workspace, &reject_id, None)),
        "reconciled": reviewer.reconcile_action(&workspace, &env("MIVU_SDK_UNCERTAIN_ACTION"), "done", None)?,
    });
    let native = client.run(&workspace, &RunRequest::native(env("MIVU_SDK_QUESTION")))?;
    let runs: Vec<String> = client
        .runs(&workspace)?
        .into_iter()
        .map(|run| run.id)
        .collect();
    let report = json!({
        "health": client.health()?,
        "capabilities": client.capabilities()?,
        "rejected": {
            "origin": local(Client::new("http://example.com", "token")),
            "token": local(Client::new(&origin, "bad token")),
            "workspace": local(client.runs("../x")),
        },
        "denied": failure(client.runs(&env("MIVU_SDK_OTHER_WORKSPACE"))),
        "invalid": failure(client.automation(&workspace, "approve", None)),
        "workflow": workflow,
        "native": native,
        "runs": runs,
        "automations": client.automation(&workspace, "list", None)?,
        "actions": actions,
    });
    println!("{report}");
    Ok(())
}
