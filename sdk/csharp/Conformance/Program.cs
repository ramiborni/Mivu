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
};
var name = Env("MIVU_SDK_DESTINATION");
const string hook = "https://hooks.example.com/mivu";
var added = await reviewer.AddDestinationAsync(workspace, name, hook, new[] { "notification.approved", "action.waiting" });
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
};
Console.WriteLine(JsonSerializer.Serialize(report, MivuClient.JsonOptions));
