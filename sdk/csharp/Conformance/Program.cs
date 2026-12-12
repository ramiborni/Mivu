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
};
Console.WriteLine(JsonSerializer.Serialize(report, MivuClient.JsonOptions));
