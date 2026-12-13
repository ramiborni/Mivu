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
    ["rejected"] = await client.RejectActionAsync(workspace, rejectId),
    ["conflict"] = await Failure(() => client.ApproveActionAsync(workspace, rejectId)),
    ["reconciled"] = await reviewer.ReconcileActionAsync(workspace, Env("MIVU_SDK_UNCERTAIN_ACTION"), "done"),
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
};
Console.WriteLine(JsonSerializer.Serialize(report, MivuClient.JsonOptions));
