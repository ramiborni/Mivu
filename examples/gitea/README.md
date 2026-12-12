# Gitea onboarding pilot

Mivu can discover `repoGet` directly from Gitea 1.27.3's published Swagger 2.0 document. Confirm the Authorization header mapping and approve the tool to read repository metadata with the caller's Gitea permissions.

## Prepare the host

Start a local [Gitea 1.27.3 binary](https://dl.gitea.com/gitea/1.27.3/) on loopback, using SQLite if a database is needed. Create two ordinary accounts. As the first account, create a private repository and leave the second account without access. Create a `read:repository` personal access token for each account using Gitea's application settings. The pilot used `pilot-owner` and `mivu-private` as the repo owner and name. [Gitea installation](https://docs.gitea.com/1.27/installation/install-from-binary/) · [Gitea API authentication and scopes](https://docs.gitea.com/development/api-usage/)

## Preview the published contract

Run the following from the Mivu project root with Bun and PowerShell 7.2 or later. Adjust the address to match the local Gitea instance.

```powershell
$env:MIVU_HOST_URL = 'http://127.0.0.1:3000'
$project = Join-Path ([System.IO.Path]::GetTempPath()) ("mivu-gitea-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $project | Out-Null
$swagger = Join-Path $project 'swagger.json'
Invoke-WebRequest -Uri "$env:MIVU_HOST_URL/swagger.v1.json" -OutFile $swagger
$preview = bun run --silent mivu init --root $project --openapi $swagger --json | ConvertFrom-Json
$preview.candidates | Where-Object operationId -eq 'repoGet' | ConvertTo-Json -Depth 10
```

The preview shows the original source pointer, the full route `/api/v1/repos/{owner}/{repo}`, and the published auth alternatives. `repoGet` needs a developer mapping before it is eligible. Gitea lists `AuthorizationHeaderToken` as a scheme that uses the Authorization header. The pilot verified that the same release accepts personal access tokens with the bearer prefix Mivu sends.

## Review and approve the read

```powershell
$proposal = Join-Path $project 'proposal.json'
bun run --silent mivu init --root $project --openapi $swagger --map-bearer repoGet=AuthorizationHeaderToken --json |
  Set-Content -LiteralPath $proposal -Encoding utf8
$review = Get-Content -Raw -LiteralPath $proposal | ConvertFrom-Json
$review.candidates | Where-Object operationId -eq 'repoGet' | ConvertTo-Json -Depth 10

bun run --silent mivu init --root $project --apply $proposal --allow repoGet
```

The proposal shows one eligible GET with required `owner` and `repo` arguments. Apply returns `registered` and creates `.mivu/bindings.json` in the temporary project.

## Verify the host permission

Replace the owner and repository names if you used different ones. At each prompt, paste the indicated local test token.

```powershell
try {
  $env:MIVU_HOST_TOKEN = Read-Host 'Owner token' -MaskInput
  bun run --silent mivu tool call --root $project repoGet --arg owner=pilot-owner --arg repo=mivu-private

  $env:MIVU_HOST_TOKEN = Read-Host 'Token from the account without repo access' -MaskInput
  bun run --silent mivu tool call --root $project repoGet --arg owner=pilot-owner --arg repo=mivu-private
} finally {
  Remove-Item Env:MIVU_HOST_TOKEN -ErrorAction SilentlyContinue
}
```

The owner receives repository metadata with `private: true`. The other call exits with an error containing `host_error` and status `404`, with no repository data on stdout.

The [one-operation OpenAPI document](openapi.json) records the manual adaptation used to measure the original importer in Task 01.
