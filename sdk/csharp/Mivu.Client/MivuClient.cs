// Client for the Mivu v1 runtime API. See sdk/README.md for the protocol.
using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Mivu;

/// <summary>A failure reported by the Mivu server, or a response that was not JSON.</summary>
public sealed class MivuException : Exception
{
    public MivuException(int status, string code, string message) : base(message)
    {
        Status = status;
        Code = code;
    }

    public int Status { get; }
    public string Code { get; }
}

/// <summary>One of <see cref="Workflow"/>, <see cref="Native"/> or <see cref="External"/>.</summary>
public sealed record RunRequest
{
    [JsonPropertyName("mode")] public string Mode { get; init; } = "";
    [JsonPropertyName("tool")] public string? Tool { get; init; }
    [JsonPropertyName("args")] public IReadOnlyDictionary<string, string>? Args { get; init; }
    [JsonPropertyName("question")] public string? Question { get; init; }

    /// <summary>Calls one approved tool with string arguments.</summary>
    public static RunRequest Workflow(string tool, IReadOnlyDictionary<string, string>? args = null) =>
        new() { Mode = "workflow", Tool = tool, Args = args ?? new Dictionary<string, string>() };

    /// <summary>Runs Mivu's agent with the workspace's promoted skills.</summary>
    public static RunRequest Native(string question) => new() { Mode = "native", Question = question };

    /// <summary>Hands the question to the server's configured external agent.</summary>
    public static RunRequest External(string question) => new() { Mode = "external", Question = question };
}

/// <summary>One tool call made during a native run.</summary>
public sealed record RunStep
{
    [JsonPropertyName("tool")] public string Tool { get; init; } = "";
    [JsonPropertyName("args")] public JsonElement? Args { get; init; }
    [JsonPropertyName("status")] public string Status { get; init; } = "";
    [JsonPropertyName("result")] public JsonElement? Result { get; init; }
    [JsonPropertyName("error")] public string? Error { get; init; }
    [JsonPropertyName("httpStatus")] public int? HttpStatus { get; init; }
}

/// <summary>The server's record of one run. <see cref="Result"/> stays raw JSON.</summary>
public sealed record RunTrace
{
    [JsonPropertyName("id")] public string Id { get; init; } = "";
    [JsonPropertyName("workspace")] public string Workspace { get; init; } = "";
    [JsonPropertyName("actor")] public string Actor { get; init; } = "";
    [JsonPropertyName("mode")] public string? Mode { get; init; }
    [JsonPropertyName("status")] public string Status { get; init; } = "";
    [JsonPropertyName("tool")] public string? Tool { get; init; }
    [JsonPropertyName("args")] public Dictionary<string, string>? Args { get; init; }
    [JsonPropertyName("result")] public JsonElement? Result { get; init; }
    [JsonPropertyName("question")] public string? Question { get; init; }
    [JsonPropertyName("answer")] public string? Answer { get; init; }
    [JsonPropertyName("steps")] public List<RunStep>? Steps { get; init; }
    [JsonPropertyName("error")] public string? Error { get; init; }
    [JsonPropertyName("httpStatus")] public int? HttpStatus { get; init; }
}

/// <summary>The unauthenticated liveness response.</summary>
public sealed record Health
{
    [JsonPropertyName("status")] public string Status { get; init; } = "";
    [JsonPropertyName("version")] public int Version { get; init; }
}

/// <summary>The protocol version and accepted run modes.</summary>
public sealed record Capabilities
{
    [JsonPropertyName("version")] public int Version { get; init; }
    [JsonPropertyName("modes")] public List<string> Modes { get; init; } = new();
    [JsonPropertyName("automation")] public bool Automation { get; init; }
    [JsonPropertyName("actions")] public bool Actions { get; init; }
    [JsonPropertyName("corrections")] public bool Corrections { get; init; }
    [JsonPropertyName("skillDrafting")] public bool SkillDrafting { get; init; }
    [JsonPropertyName("skillHighlights")] public bool SkillHighlights { get; init; }
    [JsonPropertyName("automationWrites")] public bool AutomationWrites { get; init; }
    [JsonPropertyName("automationLimits")] public bool AutomationLimits { get; init; }
    [JsonPropertyName("destinations")] public bool Destinations { get; init; }
    [JsonPropertyName("automationRunNow")] public bool AutomationRunNow { get; init; }
    [JsonPropertyName("memory")] public bool Memory { get; init; }
    [JsonPropertyName("autoDrafting")] public bool AutoDrafting { get; init; }
}

/// <summary>Talks to one Mivu server with one workspace bearer token.</summary>
public sealed class MivuClient : IDisposable
{
    private static readonly Regex TokenPattern = new("^[!-~]+$", RegexOptions.CultureInvariant);
    private static readonly Regex WorkspacePattern = new("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", RegexOptions.CultureInvariant);
    private static readonly HashSet<string> LoopbackHosts = new() { "127.0.0.1", "localhost", "[::1]", "::1" };

    /// <summary>Serializer options that omit nulls, used for requests and handy for printing traces.</summary>
    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private readonly string _origin;
    private readonly string _token;
    private readonly HttpClient _http;

    /// <summary>Accepts an HTTPS origin, or an HTTP origin on a loopback address.</summary>
    public MivuClient(string origin, string token)
    {
        _origin = ParseOrigin(origin);
        if (token is null || !TokenPattern.IsMatch(token) || token.EndsWith('\n'))
            throw new ArgumentException("Supply a workspace bearer token without whitespace.", nameof(token));
        _token = token;
        _http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
        {
            Timeout = TimeSpan.FromSeconds(90),
        };
    }

    private static string ParseOrigin(string origin)
    {
        const string problem = "Use an HTTPS origin or a loopback HTTP origin.";
        if (origin is null || !Uri.TryCreate(origin, UriKind.Absolute, out var uri))
            throw new ArgumentException(problem, nameof(origin));
        bool secure = uri.Scheme == Uri.UriSchemeHttps;
        bool loopback = uri.Scheme == Uri.UriSchemeHttp && LoopbackHosts.Contains(uri.Host);
        if (!(secure || loopback) || uri.UserInfo.Length > 0 || uri.Host.Length == 0 ||
            uri.AbsolutePath != "/" || uri.Query.Length > 0 || uri.Fragment.Length > 0 ||
            origin.Contains('?') || origin.Contains('#') || origin.Contains('@'))
            throw new ArgumentException(problem, nameof(origin));
        return uri.GetLeftPart(UriPartial.Authority);
    }

    /// <summary>Reports whether the server is up. Sends no credential.</summary>
    public Task<Health> HealthAsync(CancellationToken cancellationToken = default) =>
        SendAsync<Health>(HttpMethod.Get, "/v1/health", null, false, cancellationToken);

    /// <summary>Reports the protocol version and accepted run modes. Sends no credential.</summary>
    public Task<Capabilities> CapabilitiesAsync(CancellationToken cancellationToken = default) =>
        SendAsync<Capabilities>(HttpMethod.Get, "/v1/capabilities", null, false, cancellationToken);

    /// <summary>Starts a run in the workspace and waits for its trace.</summary>
    public Task<RunTrace> RunAsync(string workspace, RunRequest request, CancellationToken cancellationToken = default) =>
        SendAsync<RunTrace>(HttpMethod.Post, WorkspacePath(workspace, "runs"), request, true, cancellationToken);

    /// <summary>Lists the workspace's run traces.</summary>
    public Task<List<RunTrace>> RunsAsync(string workspace, CancellationToken cancellationToken = default) =>
        SendAsync<List<RunTrace>>(HttpMethod.Get, WorkspacePath(workspace, "runs"), null, true, cancellationToken);

    /// <summary>Performs an automation action. Pass no input for list, jobs and tick.</summary>
    public Task<JsonElement> AutomationAsync(string workspace, string action, string? input = null,
        CancellationToken cancellationToken = default)
    {
        var path = WorkspacePath(workspace, "automation");
        var body = new Dictionary<string, string> { ["action"] = action };
        if (input is not null) body["input"] = input;
        return SendAsync<JsonElement>(HttpMethod.Post, path, body, true, cancellationToken);
    }

    /// <summary>Lists the workspace's pending actions, optionally only those in one state.</summary>
    public Task<JsonElement> ActionsAsync(string workspace, string? state = null, CancellationToken cancellationToken = default)
    {
        var path = WorkspacePath(workspace, "actions") + (state is null ? "" : "?state=" + Uri.EscapeDataString(state));
        return SendAsync<JsonElement>(HttpMethod.Get, path, null, true, cancellationToken);
    }

    /// <summary>Shows one pending action.</summary>
    public Task<JsonElement> ActionAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, ActionPath(workspace, id), null, true, cancellationToken);

    /// <summary>Approves a pending action, which sends its request.</summary>
    public Task<JsonElement> ApproveActionAsync(string workspace, string id, string? note = null,
        CancellationToken cancellationToken = default) => DecideAsync(workspace, id, "approve", note, cancellationToken);

    /// <summary>Rejects a pending action.</summary>
    public Task<JsonElement> RejectActionAsync(string workspace, string id, string? note = null,
        CancellationToken cancellationToken = default) => DecideAsync(workspace, id, "reject", note, cancellationToken);

    /// <summary>Rules an uncertain action "done" or "not_done", optionally after a read check.</summary>
    public Task<JsonElement> ReconcileActionAsync(string workspace, string id, string outcome, string? check = null,
        CancellationToken cancellationToken = default)
    {
        var path = ActionPath(workspace, id) + "/reconcile";
        var body = new Dictionary<string, string> { ["outcome"] = outcome };
        if (check is not null) body["check"] = check;
        return SendAsync<JsonElement>(HttpMethod.Post, path, body, true, cancellationToken);
    }

    /// <summary>
    /// Rejects a pending action with a note, a corrected body and the draft flag, which records a correction.
    /// With judge (a note and no corrected body) the note becomes the rubric for the write's content.
    /// </summary>
    public Task<JsonElement> RejectActionAsync(string workspace, string id, string? note, object? suggestedBody, bool draft = false,
        bool judge = false, CancellationToken cancellationToken = default)
    {
        var body = new Dictionary<string, object?>();
        if (note is not null) body["note"] = note;
        if (suggestedBody is not null) body["suggestedBody"] = suggestedBody;
        if (draft) body["draft"] = true;
        if (judge) body["judge"] = true;
        return SendAsync<JsonElement>(HttpMethod.Post, ActionPath(workspace, id) + "/reject", body, true, cancellationToken);
    }

    /// <summary>Proposes "&lt;question&gt; every &lt;n&gt; minutes" with the writes it may propose.</summary>
    public Task<JsonElement> ProposeAutomationAsync(string workspace, string input, IReadOnlyList<string>? writes = null,
        CancellationToken cancellationToken = default)
    {
        var body = new Dictionary<string, object?> { ["action"] = "propose", ["input"] = input };
        if (writes is not null) body["writes"] = writes;
        return SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "automation"), body, true, cancellationToken);
    }

    /// <summary>Replaces a schedule's write allowlist; it returns to draft until a reviewer activates it.</summary>
    public Task<JsonElement> AllowAutomationAsync(string workspace, string id, IReadOnlyList<string> writes,
        CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "automation"),
            new Dictionary<string, object?> { ["action"] = "allow", ["input"] = id, ["writes"] = writes }, true, cancellationToken);

    /// <summary>Proposes a schedule's destination; null means the local fixture. It applies when a reviewer activates.</summary>
    public Task<JsonElement> RouteAutomationAsync(string workspace, string id, string? destination,
        CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "automation"),
            new Dictionary<string, object?> { ["action"] = "route", ["input"] = id, ["destination"] = destination }, true, cancellationToken);

    /// <summary>Runs one job of an active schedule now, for its owner or a reviewer; a draft or paused one is refused with automation_not_active.</summary>
    public Task<JsonElement> RunAutomationAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "automation"),
            new Dictionary<string, object?> { ["action"] = "run", ["input"] = id }, true, cancellationToken);

    /// <summary>Records "correct this" on a run. Unless draft is false, the server also drafts a skill.</summary>
    public Task<JsonElement> CorrectRunAsync(string workspace, string runId, string correction, bool? draft = null,
        CancellationToken cancellationToken = default)
    {
        var body = new Dictionary<string, object?> { ["correction"] = correction };
        if (draft is not null) body["draft"] = draft.Value;
        return SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "runs", runId) + "/correct", body, true, cancellationToken);
    }

    /// <summary>Lists the workspace's corrections.</summary>
    public Task<JsonElement> CorrectionsAsync(string workspace, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, WorkspacePath(workspace, "corrections"), null, true, cancellationToken);

    /// <summary>Shows one correction.</summary>
    public Task<JsonElement> CorrectionAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, SubPath(workspace, "corrections", id), null, true, cancellationToken);

    /// <summary>Suggests variations of a correction's case.</summary>
    public Task<JsonElement> SuggestCorrectionAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "corrections", id) + "/suggest",
            new Dictionary<string, object?>(), true, cancellationToken);

    /// <summary>Drafts a skill from a correction, keeping the accepted variation IDs.</summary>
    public Task<JsonElement> DraftCorrectionAsync(string workspace, string id, IReadOnlyList<string>? accept = null,
        CancellationToken cancellationToken = default) => DraftCorrectionAsync(workspace, id, accept, null, cancellationToken);

    /// <summary>Drafts a skill from a correction together with other corrections on the same skill revision.</summary>
    public Task<JsonElement> DraftCorrectionAsync(string workspace, string id, IReadOnlyList<string>? accept, IReadOnlyList<string>? with,
        CancellationToken cancellationToken = default)
    {
        var body = new Dictionary<string, object?>();
        if (accept is not null) body["accept"] = accept;
        if (with is not null) body["with"] = with;
        return SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "corrections", id) + "/draft", body, true, cancellationToken);
    }

    /// <summary>Turns a correction into a fact: a user fact about the run's requester, or (reviewers) a workspace fact.</summary>
    public Task<JsonElement> CorrectionToFactAsync(string workspace, string id, string scope, string text,
        CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "corrections", id) + "/fact",
            new Dictionary<string, string> { ["scope"] = scope, ["text"] = text }, true, cancellationToken);

    /// <summary>Lists the facts the caller may see, newest first; by default proposed and confirmed ones.</summary>
    public Task<JsonElement> MemoryAsync(string workspace, string? scope = null, string? user = null, string? state = null,
        CancellationToken cancellationToken = default)
    {
        var query = new List<string>();
        if (scope is not null) query.Add("scope=" + Uri.EscapeDataString(scope));
        if (user is not null) query.Add("user=" + Uri.EscapeDataString(user));
        if (state is not null) query.Add("state=" + Uri.EscapeDataString(state));
        var path = WorkspacePath(workspace, "memory") + (query.Count == 0 ? "" : "?" + string.Join("&", query));
        return SendAsync<JsonElement>(HttpMethod.Get, path, null, true, cancellationToken);
    }

    /// <summary>Adds a fact; it is confirmed at once when the caller may confirm it, otherwise proposed.</summary>
    public Task<JsonElement> AddFactAsync(string workspace, string scope, string text, string? user = null,
        CancellationToken cancellationToken = default)
    {
        var body = new Dictionary<string, string> { ["scope"] = scope, ["text"] = text };
        if (user is not null) body["user"] = user;
        return SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "memory"), body, true, cancellationToken);
    }

    /// <summary>Shows one fact with its history.</summary>
    public Task<JsonElement> FactAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, SubPath(workspace, "memory", id), null, true, cancellationToken);

    /// <summary>Confirms a proposed fact.</summary>
    public Task<JsonElement> ConfirmFactAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        FactVerbAsync(workspace, id, "confirm", new Dictionary<string, string>(), cancellationToken);

    /// <summary>Rejects a proposed fact.</summary>
    public Task<JsonElement> RejectFactAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        FactVerbAsync(workspace, id, "reject", new Dictionary<string, string>(), cancellationToken);

    /// <summary>Removes a fact from use, keeping its history.</summary>
    public Task<JsonElement> RemoveFactAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        FactVerbAsync(workspace, id, "remove", new Dictionary<string, string>(), cancellationToken);

    /// <summary>Changes a fact's text.</summary>
    public Task<JsonElement> EditFactAsync(string workspace, string id, string text, CancellationToken cancellationToken = default) =>
        FactVerbAsync(workspace, id, "edit", new Dictionary<string, string> { ["text"] = text }, cancellationToken);

    /// <summary>Keeps or removes a highlighted value on a proposed fact.</summary>
    public Task<JsonElement> ResolveFactHighlightAsync(string workspace, string id, string highlightId, string decision,
        CancellationToken cancellationToken = default) =>
        FactVerbAsync(workspace, id, "highlights/" + Uri.EscapeDataString(highlightId),
            new Dictionary<string, string> { ["decision"] = decision }, cancellationToken);

    /// <summary>Erases every fact about a user, history included. The user or a reviewer.</summary>
    public Task<JsonElement> EraseUserFactsAsync(string workspace, string userId, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Delete, SubPath(workspace, "memory/users", userId), null, true, cancellationToken);

    /// <summary>Reads the workspace's drafting threshold.</summary>
    public Task<JsonElement> DraftThresholdAsync(string workspace, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, WorkspacePath(workspace, "skills/threshold"), null, true, cancellationToken);

    /// <summary>Sets the drafting threshold, a whole number from 0 (off) to 20. Reviewers only.</summary>
    public Task<JsonElement> SetDraftThresholdAsync(string workspace, int threshold, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "skills/threshold"),
            new Dictionary<string, int> { ["threshold"] = threshold }, true, cancellationToken);

    /// <summary>Lists the workspace's automatic drafting jobs.</summary>
    public Task<JsonElement> DraftingJobsAsync(string workspace, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, WorkspacePath(workspace, "drafting-jobs"), null, true, cancellationToken);

    private Task<JsonElement> FactVerbAsync(string workspace, string id, string verb, object body, CancellationToken cancellationToken) =>
        SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "memory", id) + "/" + verb, body, true, cancellationToken);

    /// <summary>Lists the drafts made from a correction.</summary>
    public Task<JsonElement> CorrectionDraftsAsync(string workspace, string id, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, SubPath(workspace, "corrections", id) + "/drafts", null, true, cancellationToken);

    /// <summary>Reports each promoted skill's recent corrections and rejections.</summary>
    public Task<JsonElement> SkillHealthAsync(string workspace, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, WorkspacePath(workspace, "skills") + "/health", null, true, cancellationToken);

    /// <summary>Keeps or removes a highlighted value on a skill proposal. Reviewers only.</summary>
    public Task<JsonElement> ResolveHighlightAsync(string workspace, string proposalId, string highlightId, string decision,
        CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "skills", proposalId) + "/highlights/" + Uri.EscapeDataString(highlightId),
            new Dictionary<string, string> { ["decision"] = decision }, true, cancellationToken);

    /// <summary>Lists the workspace's webhook destinations. Reviewers only.</summary>
    public Task<JsonElement> DestinationsAsync(string workspace, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Get, WorkspacePath(workspace, "destinations"), null, true, cancellationToken);

    /// <summary>Adds a webhook destination; the reply carries its signing secret.</summary>
    public Task<JsonElement> AddDestinationAsync(string workspace, string name, string url, IReadOnlyList<string>? events = null,
        bool allowPrivate = false, CancellationToken cancellationToken = default)
    {
        var body = new Dictionary<string, object?> { ["name"] = name, ["url"] = url };
        if (events is not null) body["events"] = events;
        if (allowPrivate) body["allowPrivate"] = true;
        return SendAsync<JsonElement>(HttpMethod.Post, WorkspacePath(workspace, "destinations"), body, true, cancellationToken);
    }

    /// <summary>Removes a webhook destination.</summary>
    public Task<JsonElement> RemoveDestinationAsync(string workspace, string name, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Delete, SubPath(workspace, "destinations", name), null, true, cancellationToken);

    /// <summary>Replaces a destination's signing secret; the old one keeps signing for 24 hours.</summary>
    public Task<JsonElement> RotateDestinationAsync(string workspace, string name, CancellationToken cancellationToken = default) =>
        SendAsync<JsonElement>(HttpMethod.Post, SubPath(workspace, "destinations", name) + "/rotate",
            new Dictionary<string, object?>(), true, cancellationToken);

    private static string SubPath(string workspace, string resource, string id) =>
        WorkspacePath(workspace, resource) + "/" + Uri.EscapeDataString(id ?? throw new ArgumentNullException(nameof(id)));

    private Task<JsonElement> DecideAsync(string workspace, string id, string verb, string? note, CancellationToken cancellationToken)
    {
        var path = ActionPath(workspace, id) + "/" + verb;
        var body = new Dictionary<string, string>();
        if (note is not null) body["note"] = note;
        return SendAsync<JsonElement>(HttpMethod.Post, path, body, true, cancellationToken);
    }

    private static string ActionPath(string workspace, string id) =>
        WorkspacePath(workspace, "actions") + "/" + Uri.EscapeDataString(id ?? throw new ArgumentNullException(nameof(id)));

    private static string WorkspacePath(string workspace, string resource)
    {
        if (workspace is null || !WorkspacePattern.IsMatch(workspace) || workspace.EndsWith('\n'))
            throw new ArgumentException("Invalid workspace ID.", nameof(workspace));
        return "/v1/workspaces/" + workspace + "/" + resource;
    }

    private async Task<T> SendAsync<T>(HttpMethod method, string path, object? payload, bool authenticated,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(method, _origin + path);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (payload is not null)
        {
            var json = JsonSerializer.Serialize(payload, payload.GetType(), JsonOptions);
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }
        if (authenticated) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _token);

        using var response = await _http.SendAsync(request, cancellationToken).ConfigureAwait(false);
        var data = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
        int status = (int)response.StatusCode;
        if (status < 200 || status > 299)
        {
            string code = "request_failed", message = "Mivu request failed.";
            try
            {
                using var document = JsonDocument.Parse(data);
                if (document.RootElement.ValueKind == JsonValueKind.Object)
                {
                    if (document.RootElement.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String &&
                        e.GetString() is { Length: > 0 } c) code = c;
                    if (document.RootElement.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String &&
                        m.GetString() is { Length: > 0 } t) message = t;
                }
            }
            catch (JsonException)
            {
                throw new MivuException(status, "invalid_response", "Mivu returned invalid JSON.");
            }
            throw new MivuException(status, code, message);
        }
        try
        {
            var value = JsonSerializer.Deserialize<T>(data, JsonOptions);
            if (value is null) throw new MivuException(status, "invalid_response", "Mivu returned invalid JSON.");
            return value;
        }
        catch (JsonException)
        {
            throw new MivuException(status, "invalid_response", "Mivu returned invalid JSON.");
        }
    }

    public void Dispose() => _http.Dispose();
}
