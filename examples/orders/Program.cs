using System.Net.Http.Headers;

var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();

var identities = new Dictionary<string, FixtureIdentity>(StringComparer.Ordinal);
AddIdentity("MIVU_FIXTURE_READER_A_TOKEN", new("demo-a", CanReadOrders: true));
AddIdentity("MIVU_FIXTURE_VIEWER_A_TOKEN", new("demo-a", CanReadOrders: false));
AddIdentity("MIVU_FIXTURE_READER_B_TOKEN", new("demo-b", CanReadOrders: true));

var orders = new Dictionary<(string Workspace, string Order), OrderStatus>
{
    [("demo-a", "ord-100")] = new("ord-100", "shipped"),
    [("demo-b", "ord-100")] = new("ord-100", "processing"),
    [("demo-a", "ord-200")] = new("ord-200", "processing"),
    [("demo-b", "ord-200")] = new("ord-200", "processing"),
    [("demo-a", "ord-841")] = new("ord-841", "processing"),
    [("demo-a", "ord-842")] = new("ord-842", "processing"),
    [("demo-a", "ord-843")] = new("ord-843", "shipped"),
    [("demo-b", "ord-841")] = new("ord-841", "processing"),
};

app.MapGet("/openapi.json", () =>
    Results.File(Path.Combine(AppContext.BaseDirectory, "openapi.json"), "application/json"));

app.MapGet("/workspaces/{workspaceId}/orders/{orderId}", (HttpRequest request, string workspaceId, string orderId) =>
{
    if (!AuthenticationHeaderValue.TryParse(request.Headers.Authorization, out var authorization) ||
        !authorization.Scheme.Equals("Bearer", StringComparison.OrdinalIgnoreCase) ||
        authorization.Parameter is null ||
        !identities.TryGetValue(authorization.Parameter, out var identity))
    {
        return Results.Unauthorized();
    }

    if (!identity.CanReadOrders || identity.WorkspaceId != workspaceId)
    {
        return Results.StatusCode(StatusCodes.Status403Forbidden);
    }

    return orders.TryGetValue((workspaceId, orderId), out var order)
        ? Results.Ok(order)
        : Results.NotFound();
});

// The write operation is present in the fixture contract for discovery. It has no write behavior.
app.MapPost("/workspaces/{workspaceId}/orders/{orderId}/archive",
    () => Results.StatusCode(StatusCodes.Status501NotImplemented));

app.Run();

void AddIdentity(string credentialVariable, FixtureIdentity identity)
{
    var token = Environment.GetEnvironmentVariable(credentialVariable);
    if (string.IsNullOrWhiteSpace(token) || !identities.TryAdd(token, identity))
    {
        throw new InvalidOperationException($"Set {credentialVariable} to a distinct fixture token.");
    }
}

sealed record FixtureIdentity(string WorkspaceId, bool CanReadOrders);
sealed record OrderStatus(string OrderId, string Status);
