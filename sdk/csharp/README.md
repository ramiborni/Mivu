# Mivu C# client

Experimental client for the Mivu runtime server (protocol v1). Needs .NET 8 or later and no extra packages. Apache-2.0.

## Install

Reference the project until a package is published:

```sh
dotnet add reference path/to/sdk/csharp/Mivu.Client/Mivu.Client.csproj
```

## Usage

```csharp
using Mivu;

using var client = new MivuClient("https://mivu.example.com", Environment.GetEnvironmentVariable("MIVU_TOKEN")!);
var health = await client.HealthAsync();
var trace = await client.RunAsync("demo-a", RunRequest.Workflow("getOrderStatus",
    new Dictionary<string, string> { ["orderId"] = "ord-100" }));
Console.WriteLine($"{trace.Status}: {trace.Result}");
try { await client.AutomationAsync("demo-a", "approve"); }
catch (MivuException error) { Console.WriteLine($"{error.Status} {error.Code}: {error.Message}"); }
```

Invalid origins, tokens and workspace IDs throw `ArgumentException` before anything is sent. See [../README.md](../README.md) for the protocol and the rules every client follows. The conformance program is in `Conformance/` (`dotnet run --project Conformance`).
