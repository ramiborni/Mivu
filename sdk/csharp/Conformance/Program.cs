// Protocol v1 conformance program for the C# client. See sdk/README.md.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Mivu;

static string Env(string name) =>
    Environment.GetEnvironmentVariable(name) is { Length: > 0 } value ? value : throw new InvalidOperationException(name + " is required.");

static async Task<bool> Rejects(Func<Task> action)
{
    try { await action(); }
    catch (MivuException) { return false; }
    catch (ArgumentException) { return true; }
    return false;
}

static async Task<object> Failure(Func<Task> action)
{
    try { await action(); }
    catch (MivuException error) { return new Dictionary<string, object> { ["status"] = error.Status, ["code"] = error.Code }; }
    throw new InvalidOperationException("The request unexpectedly succeeded.");
}

var workspace = Env("MIVU_SDK_WORKSPACE");
using var client = new MivuClient(Env("MIVU_SDK_ORIGIN"), Env("MIVU_SDK_TOKEN"));
var toolArgs = JsonSerializer.Deserialize<Dictionary<string, string>>(Env("MIVU_SDK_ARGS"))!;

var rejected = new Dictionary<string, bool>
{
    ["origin"] = await Rejects(() => { new MivuClient("http://example.com", "token").Dispose(); return Task.CompletedTask; }),
    ["token"] = await Rejects(() => { new MivuClient(Env("MIVU_SDK_ORIGIN"), "bad token").Dispose(); return Task.CompletedTask; }),
    ["workspace"] = await Rejects(() => client.RunsAsync("../x")),
};
var denied = await Failure(() => client.RunsAsync(Env("MIVU_SDK_OTHER_WORKSPACE")));
var invalid = await Failure(() => client.AutomationAsync(workspace, "approve"));
var workflow = await client.RunAsync(workspace, RunRequest.Workflow(Env("MIVU_SDK_TOOL"), toolArgs));
using var reviewer = new MivuClient(Env("MIVU_SDK_ORIGIN"), Env("MIVU_SDK_REVIEWER_TOKEN"));
var approveId = Env("MIVU_SDK_APPROVE_ACTION");
var rejectId = Env("MIVU_SDK_REJECT_ACTION");
var pending = (await client.ActionsAsync(workspace, "pending")).EnumerateArray().Select(action => action.GetProperty("id").GetString()).ToList();
var actions = new Dictionary<string, object?>
{
    ["pending"] = pending,
    ["shown"] = await client.ActionAsync(workspace, approveId),
    ["approved"] = await client.ApproveActionAsync(workspace, approveId, "Approved by the SDK."),
    ["rejected"] = await client.RejectActionAsync(workspace, rejectId, "Mention the caller.",
        new Dictionary<string, string> { ["text"] = "Customer called about ord-100." }),
    ["conflict"] = await Failure(() => client.ApproveActionAsync(workspace, rejectId)),
    ["judged"] = await Failure(() => client.RejectActionAsync(workspace, rejectId, null, null, judge: true)),
    ["reconciled"] = await reviewer.ReconcileActionAsync(workspace, Env("MIVU_SDK_UNCERTAIN_ACTION"), "done"),
};
string Id(JsonElement item) => item.GetProperty("id").GetString()!;
var corrected = await client.CorrectRunAsync(workspace, workflow.Id, "Mention the carrier.", false);
var all = (await client.CorrectionsAsync(workspace)).EnumerateArray().ToList();
var rejection = all.First(item => item.GetProperty("actionId").ValueKind == JsonValueKind.String
    && item.GetProperty("actionId").GetString() == rejectId);
var learning = new Dictionary<string, object?>
{
    ["corrected"] = corrected,
    ["corrections"] = all.Select(Id).ToList(),
    ["shown"] = await client.CorrectionAsync(workspace, Id(corrected)),
    ["drafts"] = await client.CorrectionDraftsAsync(workspace, Id(corrected)),
    ["rejection"] = rejection,
    ["suggest"] = await Failure(() => client.SuggestCorrectionAsync(workspace, Id(rejection))),
    ["draft"] = await Failure(() => client.DraftCorrectionAsync(workspace, Id(rejection))),
    ["health"] = await client.SkillHealthAsync(workspace),
    ["highlight"] = await Failure(() => reviewer.ResolveHighlightAsync(workspace, "missing", "h1", "keep")),
    ["draftWith"] = await Failure(() => client.DraftCorrectionAsync(workspace, Id(rejection), null, new[] { Id(corrected) })),
};
var name = Env("MIVU_SDK_DESTINATION");
var addedFact = await client.AddFactAsync(workspace, "user", "Prefers updates by email (" + name + ").");
var proposedFact = await client.AddFactAsync(workspace, "workspace", "Orders ship from Tunis (" + name + ").");
var declinedFact = await client.AddFactAsync(workspace, "workspace", "Orders ship from Sfax (" + name + ").");
var memory = new Dictionary<string, object?>
{
    ["added"] = addedFact,
    ["listed"] = (await client.MemoryAsync(workspace, "user", "operator-a")).EnumerateArray().Select(Id).ToList(),
    ["edited"] = await client.EditFactAsync(workspace, Id(addedFact), "Prefers updates by email in English (" + name + ")."),
    ["history"] = await client.FactAsync(workspace, Id(addedFact)),
    ["notProposed"] = await Failure(() => client.ConfirmFactAsync(workspace, Id(addedFact))),
    ["highlight"] = await Failure(() => client.ResolveFactHighlightAsync(workspace, Id(addedFact), "h1", "keep")),
    ["denied"] = await Failure(() => client.AddFactAsync(workspace, "user", "Prefers phone calls.", "reviewer-a")),
    ["missing"] = await Failure(() => client.FactAsync(workspace, "fact-missing")),
    ["proposed"] = proposedFact,
    ["confirmed"] = await reviewer.ConfirmFactAsync(workspace, Id(proposedFact)),
    ["removed"] = await reviewer.RemoveFactAsync(workspace, Id(proposedFact)),
    ["rejected"] = await reviewer.RejectFactAsync(workspace, Id(declinedFact)),
    ["fromCorrection"] = await client.CorrectionToFactAsync(workspace, Id(corrected), "user", "Wants the carrier named (" + name + ")."),
    ["erased"] = await client.EraseUserFactsAsync(workspace, "operator-a"),
};
var threshold = (await client.DraftThresholdAsync(workspace)).GetProperty("threshold").GetInt32();
var drafting = new Dictionary<string, object?>
{
    ["threshold"] = threshold,
    ["set"] = await reviewer.SetDraftThresholdAsync(workspace, threshold),
    ["refused"] = await Failure(() => client.SetDraftThresholdAsync(workspace, threshold)),
    ["jobs"] = await client.DraftingJobsAsync(workspace),
};
const string hook = "https://hooks.example.com/mivu";
var added = await reviewer.AddDestinationAsync(workspace, name, hook, new[] { "notification.approved", "action.waiting", "skill.drafted" });
var exists = await Failure(() => reviewer.AddDestinationAsync(workspace, name, hook));
var listed = (await reviewer.DestinationsAsync(workspace)).EnumerateArray().Select(item => item.GetProperty("name").GetString()).ToList();
var rotated = await reviewer.RotateDestinationAsync(workspace, name);
var proposed = await client.ProposeAutomationAsync(workspace, "What is the status of order ord-100? every 60 minutes", new[] { "noteCreate" });
var proposedId = Id(proposed);
var automation = new Dictionary<string, object?>
{
    ["proposed"] = proposed,
    ["routed"] = await client.RouteAutomationAsync(workspace, proposedId, name),
    ["allowed"] = await reviewer.AllowAutomationAsync(workspace, proposedId, new[] { "noteCreate" }),
    ["notActive"] = await Failure(() => client.RunAutomationAsync(workspace, proposedId)),
    ["activated"] = await reviewer.AutomationAsync(workspace, "activate", proposedId),
    ["notPaused"] = await Failure(() => reviewer.AutomationAsync(workspace, "resume", proposedId)),
    ["ran"] = await client.RunAutomationAsync(workspace, proposedId),
    ["listed"] = (await client.AutomationAsync(workspace, "list")).EnumerateArray().First(item => Id(item) == proposedId),
};
var destinations = new Dictionary<string, object?>
{
    ["added"] = added, ["exists"] = exists, ["listed"] = listed, ["rotated"] = rotated,
    ["removed"] = await reviewer.RemoveDestinationAsync(workspace, name),
};
var native = await client.RunAsync(workspace, RunRequest.Native(Env("MIVU_SDK_QUESTION")));
var runs = (await client.RunsAsync(workspace)).Select(run => run.Id).ToList();

var report = new Dictionary<string, object?>
{
    ["health"] = await client.HealthAsync(),
    ["capabilities"] = await client.CapabilitiesAsync(),
    ["rejected"] = rejected,
    ["denied"] = denied,
    ["invalid"] = invalid,
    ["workflow"] = workflow,
    ["native"] = native,
    ["runs"] = runs,
    ["automations"] = await client.AutomationAsync(workspace, "list"),
    ["actions"] = actions,
    ["learning"] = learning,
    ["automation"] = automation,
    ["destinations"] = destinations,
    ["memory"] = memory,
    ["drafting"] = drafting,
};
Console.WriteLine(JsonSerializer.Serialize(report, MivuClient.JsonOptions));
