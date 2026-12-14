# frozen_string_literal: true

# Protocol v1 conformance program for the Ruby client. See sdk/README.md.
require "json"
require "mivu"

def env(name)
  value = ENV.fetch(name, "")
  abort("#{name} is required.") if value.empty?
  value
end

def rejects
  yield
  false
rescue Mivu::Error
  false
rescue ArgumentError
  true
end

def failure
  yield
  raise "The request unexpectedly succeeded."
rescue Mivu::Error => e
  { "status" => e.status, "code" => e.code }
end

workspace = env("MIVU_SDK_WORKSPACE")
client = Mivu::Client.new(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_TOKEN"))
rejected = {
  "origin" => rejects { Mivu::Client.new("http://example.com", "token") },
  "token" => rejects { Mivu::Client.new(env("MIVU_SDK_ORIGIN"), "bad token") },
  "workspace" => rejects { client.runs("../x") }
}
denied = failure { client.runs(env("MIVU_SDK_OTHER_WORKSPACE")) }
invalid = failure { client.automation(workspace, "approve") }
workflow = client.run(workspace, Mivu::Client.workflow(env("MIVU_SDK_TOOL"), JSON.parse(env("MIVU_SDK_ARGS"))))
reviewer = Mivu::Client.new(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_REVIEWER_TOKEN"))
approve_id = env("MIVU_SDK_APPROVE_ACTION")
reject_id = env("MIVU_SDK_REJECT_ACTION")
actions = {
  "pending" => client.actions(workspace, "pending").map { |action| action["id"] },
  "shown" => client.action(workspace, approve_id),
  "approved" => client.approve_action(workspace, approve_id, "Approved by the SDK."),
  "rejected" => client.reject_action(workspace, reject_id, "Mention the caller.",
                                    suggested_body: { "text" => "Customer called about ord-100." }),
  "conflict" => failure { client.approve_action(workspace, reject_id) },
  "judged" => failure { client.reject_action(workspace, reject_id, judge: true) },
  "reconciled" => reviewer.reconcile_action(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done")
}
corrected = client.correct_run(workspace, workflow["id"], "Mention the carrier.", false)
all = client.corrections(workspace)
rejection = all.find { |item| item["actionId"] == reject_id }
learning = {
  "corrected" => corrected,
  "corrections" => all.map { |item| item["id"] },
  "shown" => client.correction(workspace, corrected["id"]),
  "drafts" => client.correction_drafts(workspace, corrected["id"]),
  "rejection" => rejection,
  "suggest" => failure { client.suggest_correction(workspace, rejection["id"]) },
  "draft" => failure { client.draft_correction(workspace, rejection["id"]) },
  "health" => client.skill_health(workspace),
  "highlight" => failure { reviewer.resolve_highlight(workspace, "missing", "h1", "keep") }
}
name = env("MIVU_SDK_DESTINATION")
hook = "https://hooks.example.com/mivu"
added = reviewer.add_destination(workspace, name, hook, events: ["notification.approved", "action.waiting"])
exists = failure { reviewer.add_destination(workspace, name, hook) }
listed = reviewer.destinations(workspace).map { |item| item["name"] }
rotated = reviewer.rotate_destination(workspace, name)
proposed = client.propose_automation(workspace, "What is the status of order ord-100? every 60 minutes", ["noteCreate"])
automation = {
  "proposed" => proposed,
  "routed" => client.route_automation(workspace, proposed["id"], name),
  "allowed" => reviewer.allow_automation(workspace, proposed["id"], ["noteCreate"]),
  "notActive" => failure { client.run_automation(workspace, proposed["id"]) },
  "activated" => reviewer.automation(workspace, "activate", proposed["id"]),
  "notPaused" => failure { reviewer.automation(workspace, "resume", proposed["id"]) },
  "ran" => client.run_automation(workspace, proposed["id"]),
  "listed" => client.automation(workspace, "list").find { |item| item["id"] == proposed["id"] }
}
destinations = {
  "added" => added, "exists" => exists, "listed" => listed, "rotated" => rotated,
  "removed" => reviewer.remove_destination(workspace, name)
}
native = client.run(workspace, Mivu::Client.native(env("MIVU_SDK_QUESTION")))

puts JSON.generate({
  "health" => client.health,
  "capabilities" => client.capabilities,
  "rejected" => rejected,
  "denied" => denied,
  "invalid" => invalid,
  "workflow" => workflow,
  "native" => native,
  "runs" => client.runs(workspace).map { |run| run["id"] },
  "automations" => client.automation(workspace, "list"),
  "actions" => actions,
  "learning" => learning,
  "automation" => automation,
  "destinations" => destinations
})
