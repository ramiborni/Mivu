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
        "rejected": client.reject_action_with(&workspace, &reject_id, Some("Mention the caller."),
            Some(json!({ "text": "Customer called about ord-100." })), false)?,
        "conflict": failure(client.approve_action(&workspace, &reject_id, None)),
        "judged": failure(client.reject_action_judged(&workspace, &reject_id, "")),
        "reconciled": reviewer.reconcile_action(&workspace, &env("MIVU_SDK_UNCERTAIN_ACTION"), "done", None)?,
    });
    let corrected = client.correct_run(
        &workspace,
        &workflow.id,
        "Mention the carrier.",
        Some(false),
    )?;
    let corrected_id = corrected["id"].as_str().unwrap_or_default().to_owned();
    let all = client.corrections(&workspace)?;
    let rejection = all
        .iter()
        .find(|item| item["actionId"] == Value::from(reject_id.as_str()))
        .cloned()
        .unwrap_or(Value::Null);
    let rejection_id = rejection["id"].as_str().unwrap_or_default().to_owned();
    let correction_ids: Vec<Value> = all.iter().map(|item| item["id"].clone()).collect();
    let learning = json!({
        "corrected": corrected,
        "corrections": correction_ids,
        "shown": client.correction(&workspace, &corrected_id)?,
        "drafts": client.correction_drafts(&workspace, &corrected_id)?,
        "rejection": rejection,
        "suggest": failure(client.suggest_correction(&workspace, &rejection_id)),
        "draft": failure(client.draft_correction(&workspace, &rejection_id, None, None)),
        "health": client.skill_health(&workspace)?,
        "highlight": failure(reviewer.resolve_highlight(&workspace, "missing", "h1", "keep")),
        "draftWith": failure(client.draft_correction(
            &workspace,
            &rejection_id,
            None,
            Some(&[corrected_id.as_str()]),
        )),
    });
    let name = env("MIVU_SDK_DESTINATION");
    let fact_text = |text: &str| format!("{text} ({name}).");
    let id_of = |value: &Value| value["id"].as_str().unwrap_or_default().to_owned();
    let added_fact = client.add_fact(
        &workspace,
        "user",
        &fact_text("Prefers updates by email"),
        None,
    )?;
    let added_id = id_of(&added_fact);
    let proposed_fact = client.add_fact(
        &workspace,
        "workspace",
        &fact_text("Orders ship from Tunis"),
        None,
    )?;
    let proposed_fact_id = id_of(&proposed_fact);
    let declined_fact = client.add_fact(
        &workspace,
        "workspace",
        &fact_text("Orders ship from Sfax"),
        None,
    )?;
    let facts: Vec<Value> = client
        .memory(&workspace, Some("user"), Some("operator-a"), None)?
        .into_iter()
        .map(|fact| fact["id"].clone())
        .collect();
    let memory = json!({
        "added": added_fact,
        "listed": facts,
        "edited": client.edit_fact(&workspace, &added_id, &fact_text("Prefers updates by email in English"))?,
        "history": client.fact(&workspace, &added_id)?,
        "notProposed": failure(client.confirm_fact(&workspace, &added_id)),
        "highlight": failure(client.resolve_fact_highlight(&workspace, &added_id, "h1", "keep")),
        "denied": failure(client.add_fact(&workspace, "user", "Prefers phone calls.", Some("reviewer-a"))),
        "missing": failure(client.fact(&workspace, "fact-missing")),
        "proposed": proposed_fact,
        "confirmed": reviewer.confirm_fact(&workspace, &proposed_fact_id)?,
        "removed": reviewer.remove_fact(&workspace, &proposed_fact_id)?,
        "rejected": reviewer.reject_fact(&workspace, &id_of(&declined_fact))?,
        "fromCorrection": client.correction_to_fact(&workspace, &corrected_id, "user", &fact_text("Wants the carrier named"))?,
        "erased": client.erase_user_facts(&workspace, "operator-a")?,
    });
    let threshold = client.draft_threshold(&workspace)?["threshold"]
        .as_u64()
        .unwrap_or_default() as u32;
    let drafting = json!({
        "threshold": threshold,
        "set": reviewer.set_draft_threshold(&workspace, threshold)?,
        "refused": failure(client.set_draft_threshold(&workspace, threshold)),
        "jobs": client.drafting_jobs(&workspace)?,
    });
    let hook = "https://hooks.example.com/mivu";
    let added = reviewer.add_destination(
        &workspace,
        &name,
        hook,
        Some(&["notification.approved", "action.waiting", "skill.drafted"]),
        false,
    )?;
    let exists = failure(reviewer.add_destination(&workspace, &name, hook, None, false));
    let listed: Vec<Value> = reviewer
        .destinations(&workspace)?
        .into_iter()
        .map(|item| item["name"].clone())
        .collect();
    let rotated = reviewer.rotate_destination(&workspace, &name)?;
    let proposed = client.propose_automation(
        &workspace,
        "What is the status of order ord-100? every 60 minutes",
        Some(&["noteCreate"]),
    )?;
    let proposed_id = proposed["id"].as_str().unwrap_or_default().to_owned();
    let routed = client.route_automation(&workspace, &proposed_id, Some(&name))?;
    let allowed = reviewer.allow_automation(&workspace, &proposed_id, &["noteCreate"])?;
    let not_active = failure(client.run_automation(&workspace, &proposed_id));
    let activated = reviewer.automation(&workspace, "activate", Some(&proposed_id))?;
    let not_paused = failure(reviewer.automation(&workspace, "resume", Some(&proposed_id)));
    let ran = client.run_automation(&workspace, &proposed_id)?;
    let schedules = client.automation(&workspace, "list", None)?;
    let listed_schedule = schedules
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .find(|item| item["id"] == Value::from(proposed_id.as_str()))
        })
        .cloned()
        .unwrap_or(Value::Null);
    let automation = json!({
        "proposed": proposed, "routed": routed, "allowed": allowed, "activated": activated,
        "notPaused": not_paused, "notActive": not_active, "ran": ran, "listed": listed_schedule,
    });
    let destinations = json!({
        "added": added, "exists": exists, "listed": listed, "rotated": rotated,
        "removed": reviewer.remove_destination(&workspace, &name)?,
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
        "learning": learning,
        "automation": automation,
        "destinations": destinations,
        "memory": memory,
        "drafting": drafting,
    });
    println!("{report}");
    Ok(())
}
