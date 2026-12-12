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
  "automations" => client.automation(workspace, "list")
})
