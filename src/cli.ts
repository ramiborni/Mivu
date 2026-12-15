import { join } from "node:path";
import { parseArgs } from "node:util";
import { callHttpTool, ToolError } from "./http-tool";
import { applyProposal, createProposal } from "./init";
import { applySync, previewSync, type SyncAction } from "./contract-sync";
import { inspectProposal } from "./inspect";
import { runAgent } from "./agent";
import { skillCommand, skillUsage } from "./skill-cli";
import { authorizeSkillActor, missingCredentialVariables } from "./skill-policy";
import { runWorkspaceAgent } from "./workspace-agent";
import { automationAction, type AutomationAction } from "./automation";
import { startStudio } from "./studio";
import { destinationAction, type DestinationAction } from "./destinations";
import { addFact, decideFact, editFact, eraseUserFacts, factHistory, listFacts, removeFact, resolveFactHighlight, type FactScope, type FactState } from "./memory";
import { listDraftingJobs } from "./auto-drafting";
import { correctionToFact, correctRun, draftThreshold, listCorrections, setDraftThreshold, showCorrection, skillHealth } from "./corrections";
import { draftAfterCorrection, draftFromCorrections, listDrafts, suggestVariations } from "./skill-drafting";
import { closeStores, migrateStore } from "./store/index";
import { decidePendingAction, describeDuplicates, listPendingActions, reconcilePendingAction, showPendingAction } from "./pending-actions";

const migrateUsage = "Usage: mivu migrate --root <project> (applies Mivu's migrations to the database MIVU_DATABASE_URL names, or the project's SQLite file)";
const toolUsage = "Usage: bun run --silent mivu tool call --root <host> <tool> --arg <key=value>";
const initUsage = "Usage: mivu init --root <project> (--openapi <file> [--map-bearer <operationId>=<scheme>]... [--json] | --apply <proposal> --allow <operationId>... [--risk <low|medium|high> --by <reviewer>] [--reviewer-required [--by <reviewer>]] | --sync <file> [--map-bearer <operationId>=<scheme>]... [--json] | --apply-sync <preview> --allow <operationId> --action <add|update|remove|adopt>)";
const syncActions: readonly SyncAction[] = ["add", "update", "remove", "adopt"];
const runUsage = "Usage: mivu run --root <project> <question>"
  + " | mivu run correct <runId> --correction <text> [--no-draft] --root <project> --workspace <workspace>";
const correctionUsage = "Usage: mivu correction <list|show|suggest|draft|drafts|jobs> [<id>] (draft: <id>... several on one skill revision) [--accept v1,v2] [--held-out <cases.json>] --root <project> --workspace <workspace>"
  + " | mivu correction fact <id> --scope <user|workspace> --text <fact> --root <project> --workspace <workspace>";
const workspacePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const actionUsage = "Usage: mivu action <list|show|approve|reject> [<id>] --root <project> --workspace <workspace> [--note <text>]"
  + " [--suggested-body <json>] [--draft] [--judge] (reject only; --draft and --judge need --note; --judge judges the write's content by the note)"
  + " | mivu action reconcile <id> (--done|--not-done) [--check <readOperation>] --root <project> --workspace <workspace>";
const destinationUsage = "Usage: mivu destination <add <name> --url <https-url> [--event <notification.approved|action.waiting|skill.drafted|run.recorded|action.changed|skill.decided|fact.changed|thread.message|thread.resumed|teach.changed>]... [--allow-private]|list|remove <name>|rotate <name>> --root <project> --workspace <workspace>";
const memoryUsage = "Usage: mivu memory add <text> --scope <user|workspace> [--user <id>]"
  + " | mivu memory list [--scope <user|workspace>] [--user <id>] [--state <proposed|confirmed|rejected|removed|all>]"
  + " | mivu memory <confirm|reject|remove|history> <id> | mivu memory edit <id> <text> | mivu memory remove --user <id> --all"
  + " | mivu memory highlight <id> <highlightId> <keep|remove>"
  + " (each with --root <project> --workspace <workspace>)";
const automationUsage = "Usage: mivu automation <propose|allow|activate|resume|run|list|jobs|tick|approve|reject|deliver|reconcile> --root <project> --workspace <workspace> [--writes <op,op>]"
  + " | mivu automation route <id> (--destination <name>|--no-destination) --root <project> --workspace <workspace>";

async function init(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      root: { type: "string" },
      openapi: { type: "string" },
      json: { type: "boolean" },
      apply: { type: "string" },
      allow: { type: "string", multiple: true },
      inspect: { type: "string" },
      "inspection-file": { type: "string" },
      "base-url-env": { type: "string" },
      "bearer-token-env": { type: "string" },
      "map-bearer": { type: "string", multiple: true },
      sync: { type: "string" },
      "apply-sync": { type: "string" },
      action: { type: "string" },
      risk: { type: "string" },
      "reviewer-required": { type: "boolean" },
      by: { type: "string" },
    },
  });
  if (!values.root) throw new ToolError("invalid_command", initUsage);
  const bearerMappings = (values["map-bearer"] ?? []).map((entry) => {
    const mapping = entry.split("=");
    if (mapping.length !== 2 || !mapping[0] || !mapping[1]) throw new ToolError("invalid_command", initUsage);
    return { operationId: mapping[0], scheme: mapping[1] };
  });
  const mapping = bearerMappings.length > 0;
  const allow = values.allow ?? [];
  const environment = {
    baseUrlEnv: values["base-url-env"] ?? "MIVU_HOST_URL",
    bearerTokenEnv: values["bearer-token-env"] ?? "MIVU_HOST_TOKEN",
  };

  const reviewing = values.risk !== undefined || values["reviewer-required"] !== undefined;
  if ((values.by !== undefined && (!reviewing || !values.by)) || (values.risk !== undefined && !values.by)) {
    throw new ToolError("invalid_command", initUsage);
  }
  if (reviewing && (!values.apply || allow.length !== 1 || values["reviewer-required"] === false
    || (values.risk !== undefined && !["low", "medium", "high"].includes(values.risk)))) {
    throw new ToolError("invalid_command", initUsage);
  }
  if (values["apply-sync"]) {
    const action = values.action as SyncAction | undefined;
    if (allow.length !== 1 || !action || !syncActions.includes(action) || values.sync || values.openapi || values.apply
      || values.inspect || values["inspection-file"] || values["base-url-env"] || values["bearer-token-env"] || mapping) {
      throw new ToolError("invalid_command", initUsage);
    }
    console.log(JSON.stringify(await applySync(values.root, values["apply-sync"], allow[0], action)));
    return;
  }
  if (values.action !== undefined) throw new ToolError("invalid_command", initUsage);
  if (values.sync) {
    if (values.openapi || values.apply || allow.length || values.inspect || values["inspection-file"]) {
      throw new ToolError("invalid_command", initUsage);
    }
    const preview = await previewSync(values.root, values.sync, environment, bearerMappings);
    if (values.json) {
      console.log(JSON.stringify(preview, null, 2));
      return;
    }
    console.log(`Contract sync for ${JSON.stringify(preview.source.path)}`);
    for (const change of preview.changes) {
      const detail = change.differences.length ? ` (${change.differences.join(", ")})` : "";
      console.log(`- ${change.operationId}: ${change.status}${detail}${change.reason ? ". " + change.reason : ""}`);
    }
    if (preview.omittedIneligible) {
      console.log(`${preview.omittedIneligible} unapproved operations are ineligible and omitted. Use mivu init --openapi to review them.`);
    }
    console.log("Use --json to save the preview, then --apply-sync <preview> --allow <operationId> --action <status> to apply one change.");
    return;
  }

  if (values.apply) {
    if (!allow.length || new Set(allow).size !== allow.length || values.openapi || values.inspect || values["inspection-file"]
      || values["base-url-env"] || values["bearer-token-env"] || mapping) {
      throw new ToolError("invalid_command", initUsage);
    }
    // Each selected operation is registered on its own; a failure stops before later selections.
    const review = {
      ...(values.risk ? { risk: values.risk as "low" | "medium" | "high" } : {}),
      ...(values["reviewer-required"] ? { reviewerRequired: true as const } : {}),
      ...(values.by ? { by: values.by } : {}),
    };
    for (const name of allow) console.log(JSON.stringify(await applyProposal(values.root, values.apply, name, review)));
    return;
  }
  if (!values.openapi || allow.length || (values.inspect !== undefined && values.inspect !== "codex")
    || (values.inspect && values["inspection-file"])) throw new ToolError("invalid_command", initUsage);

  const proposal = await createProposal(values.root, values.openapi, environment, bearerMappings);
  const source = values.inspect === "codex" ? { analyzer: "codex" as const }
    : values["inspection-file"] ? { analyzer: "file" as const, path: values["inspection-file"] } : undefined;
  const inspection = source && await inspectProposal(values.root, proposal.candidates, source, [
    proposal.environment.bearerTokenEnv, "MIVU_MODEL_API_KEY",
  ]);
  if (values.json) {
    console.log(JSON.stringify({ ...proposal, inspection }, null, 2));
    return;
  }
  console.log(`OpenAPI proposal for ${JSON.stringify(proposal.source.path)}`);
  for (const item of proposal.candidates) {
    const status = item.eligible ? "eligible" : `ineligible (${item.reason})`;
    const inputs = item.inputSchema?.required.join(", ") || "none";
    console.log(`- ${item.operationId ?? "unnamed"} ${item.method} ${JSON.stringify(item.path)}: ${status}`);
    console.log(`  Effect: ${item.effect}. Inputs: ${inputs}. Source: ${JSON.stringify(item.evidence)}`);
    if (item.derivedName) console.log(`  Name derived from the method and path: the source gives no operationId.`);
    if (item.risk) {
      const required = item.reviewerRequired ? " Reviewer required." : "";
      console.log(`  Risk: ${item.risk.level} (${item.risk.source}). JSON body: ${item.body ? "yes" : "none"}.${required}`);
    }
    if (item.authentication) {
      const { alternatives, bearerChoices, mappedBearer, skipped } = item.authentication;
      console.log(`  Published auth alternatives: ${JSON.stringify(alternatives)}. Bearer scheme choices: ${JSON.stringify(bearerChoices)}.`);
      if (mappedBearer) console.log(`  Confirmed bearer scheme: ${JSON.stringify(mappedBearer)}.`);
      for (const entry of skipped ?? []) console.log(`  Skipped ${entry.scheme}: ${entry.reason}`);
    }
  }
  if (inspection) {
    console.log(`Inspection (${inspection.analyzer}): ${inspection.status}`);
    for (const item of inspection.suggestions) {
      console.log(`- ${item.operationId}: ${item.description} (${item.evidence.path}:${item.evidence.line})`);
    }
    for (const item of inspection.unresolved) console.log(`- Review ${item.operationId}: ${item.question}`);
    if (inspection.discarded) console.log(`Discarded suggestions: ${inspection.discarded}`);
  }
  console.log("Use --json to save the proposal, then --apply <proposal> --allow <operationId> (repeatable) to register tools.");
}

async function main(argv: string[]) {
  if (argv[0] === "migrate") {
    const { values } = parseArgs({ args: argv.slice(1), options: { root: { type: "string" } } });
    if (!values.root) throw new ToolError("invalid_command", migrateUsage);
    const result = await migrateStore(values.root);
    console.log(JSON.stringify(result));
    await closeStores();
    return;
  }
  if (argv[0] === "studio") {
    const { values } = parseArgs({ args: argv.slice(1), options: { root: { type: "string" }, port: { type: "string" } } });
    const port = Number(values.port ?? "4310");
    if (!values.root || !Number.isInteger(port) || port < 0 || port > 65535) throw new ToolError("invalid_command", "Supply a project root and TCP port.");
    // Bun bundles Studio on the first request; without node_modules it serves an empty page instead of failing.
    if (!(await Bun.file(join(import.meta.dir, "..", "node_modules", "react", "package.json")).exists())) {
      throw new ToolError("dependencies_missing", "Studio needs its dependencies. Run `bun install` in the repository root first.");
    }
    let studio: ReturnType<typeof startStudio>;
    try {
      studio = startStudio(values.root, port);
    } catch (error) {
      if ((error as { code?: unknown })?.code === "EADDRINUSE" || /in use/i.test(String(error))) {
        throw new ToolError("port_in_use", `Port ${port} is already in use. Start Studio on another port with --port <port>.`);
      }
      throw error;
    }
    const missing = await missingCredentialVariables(values.root);
    if (missing.length) {
      console.error(`Warning: none of the workspace credential variables (${missing.join(", ")}) is set, so every credential will be refused. Start Studio from a shell where they are loaded.`);
    }
    console.log(JSON.stringify({ url: studio.url.href }));
    return;
  }
  if (argv[0] === "automation") {
    const action = argv[1] as AutomationAction;
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: {
      root: { type: "string" }, workspace: { type: "string" }, "simulate-uncertain": { type: "boolean" },
      watch: { type: "boolean" }, writes: { type: "string" }, destination: { type: "string" }, "no-destination": { type: "boolean" },
    } });
    const scoped = values.workspace;
    const writes = values.writes?.split(",").map((name) => name.trim()).filter(Boolean);
    const root = values.root;
    if (!root || !scoped || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(scoped)
      || !["propose", "activate", "resume", "list", "jobs", "tick", "approve", "reject", "deliver", "reconcile", "route", "allow", "run"].includes(action)
      || (action === "route" ? (values.destination === undefined) === !values["no-destination"]
        : values.destination !== undefined || values["no-destination"] !== undefined)
      || positionals.length !== (["list", "jobs", "tick"].includes(action) ? 0 : 1)
      || (values["simulate-uncertain"] && action !== "deliver") || (values.watch && action !== "tick")
      || (writes !== undefined && action !== "propose" && action !== "allow") || (action === "allow" && writes === undefined)) {
      throw new ToolError("invalid_command", automationUsage);
    }
    do {
      const actor = await authorizeSkillActor(root, scoped);
      const result = await automationAction(root, scoped, actor, action, positionals[0],
        { simulateUncertain: values["simulate-uncertain"], writes, routeTo: action === "route" ? values.destination ?? null : undefined });
      if (!values.watch || !("status" in result && result.status === "idle")) console.log(JSON.stringify(result));
      if (values.watch) await Bun.sleep(1000);
    } while (values.watch);
    return;
  }
  if (argv[0] === "destination") {
    const action = argv[1] as DestinationAction;
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: {
      root: { type: "string" }, workspace: { type: "string" }, url: { type: "string" },
      event: { type: "string", multiple: true }, "allow-private": { type: "boolean" },
    } });
    const { root, workspace } = values;
    const adding = action === "add";
    if (!root || !workspace || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(workspace)
      || !["add", "list", "remove", "rotate"].includes(action)
      || positionals.length !== (action === "list" ? 0 : 1)
      || (adding ? !values.url : values.url !== undefined || values.event !== undefined || values["allow-private"] !== undefined)) {
      throw new ToolError("invalid_command", destinationUsage);
    }
    const actor = await authorizeSkillActor(root, workspace);
    console.log(JSON.stringify(await destinationAction(root, workspace, actor, action,
      { name: positionals[0], url: values.url, events: values.event, allowPrivate: values["allow-private"] })));
    return;
  }
  if (argv[0] === "memory") {
    const action = argv[1];
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: {
      root: { type: "string" }, workspace: { type: "string" }, scope: { type: "string" }, user: { type: "string" },
      state: { type: "string" }, all: { type: "boolean" },
    } });
    const { root, workspace } = values;
    const erase = action === "remove" && values.all === true;
    const expected = action === "list" || erase ? 0 : action === "edit" ? 2 : action === "highlight" ? 3 : 1;
    const allowed: Record<string, string[]> = { add: ["scope", "user"], list: ["scope", "user", "state"], remove: erase ? ["user", "all"] : [] };
    const given = (["scope", "user", "state", "all"] as const).filter((key) => values[key] !== undefined);
    if (!root || !workspace || !workspacePattern.test(workspace)
      || !["add", "list", "confirm", "reject", "edit", "remove", "history", "highlight"].includes(action)
      || positionals.length !== expected || given.some((key) => !(allowed[action] ?? []).includes(key))
      || (action === "add" && !values.scope) || (erase && !values.user)
      || (values.scope !== undefined && !["user", "workspace"].includes(values.scope))
      || (values.state !== undefined && !["proposed", "confirmed", "rejected", "removed", "all"].includes(values.state))) {
      throw new ToolError("invalid_command", memoryUsage);
    }
    const context = { root, workspace, actor: await authorizeSkillActor(root, workspace) };
    const [id, text] = positionals;
    console.log(JSON.stringify(action === "add"
      ? await addFact(context, { scope: values.scope as FactScope, text: id, ...(values.user !== undefined ? { user: values.user } : {}) })
      : action === "list" ? await listFacts(context, { scope: values.scope as FactScope | undefined, user: values.user,
        state: values.state as FactState | "all" | undefined })
      : action === "confirm" || action === "reject" ? await decideFact(context, id, action === "confirm" ? "confirmed" : "rejected")
      : action === "edit" ? await editFact(context, id, text)
      : action === "history" ? await factHistory(context, id)
      : action === "highlight" ? await resolveFactHighlight(context, id, text, positionals[2])
      : erase ? await eraseUserFacts(context, values.user!)
      : await removeFact(context, id)));
    return;
  }
  if (argv[0] === "action") {
    const action = argv[1];
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: {
      root: { type: "string" }, workspace: { type: "string" }, note: { type: "string" },
      done: { type: "boolean" }, "not-done": { type: "boolean" }, check: { type: "string" },
      "suggested-body": { type: "string" }, draft: { type: "boolean" }, judge: { type: "boolean" },
    } });
    const { root, workspace, note, check } = values;
    let suggestedBody: unknown;
    if (values["suggested-body"] !== undefined) {
      try { suggestedBody = JSON.parse(values["suggested-body"]); }
      catch { throw new ToolError("invalid_command", actionUsage); }
    }
    const reconcile = action === "reconcile";
    if (!root || !workspace || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(workspace)
      || !["list", "show", "approve", "reject", "reconcile"].includes(action)
      || (reconcile ? values.done === values["not-done"] : values.done || values["not-done"] || check !== undefined)
      || positionals.length !== (action === "list" ? 0 : 1)
      || (note !== undefined && (!["approve", "reject"].includes(action) || note.length > 4_000))
      || ((suggestedBody !== undefined || values.draft !== undefined || values.judge !== undefined) && action !== "reject")
      || (values.judge && (!note?.trim() || suggestedBody !== undefined))
      || (values.draft && !note?.trim())) {
      throw new ToolError("invalid_command", actionUsage);
    }
    const actor = await authorizeSkillActor(root, workspace);
    const result = action === "list" ? await listPendingActions(root, workspace)
      : action === "show" ? await showPendingAction(root, workspace, positionals[0])
      : reconcile ? await reconcilePendingAction(root, workspace, actor, positionals[0], values.done ? "done" : "not_done", { check })
      : await decidePendingAction(root, workspace, actor, positionals[0], action === "approve" ? "approved" : "rejected",
        { note, ...(suggestedBody !== undefined ? { suggestedBody } : {}), ...(values.draft ? { draft: true } : {}), ...(values.judge ? { judge: true } : {}) });
    if (action === "list" || action === "show") {
      for (const item of Array.isArray(result) ? result : [result]) {
        const duplicate = describeDuplicates(item);
        if (duplicate) console.error(duplicate);
      }
    }
    // A rejection with the draft flag drafts at once; the rejection and its correction stay recorded if drafting fails.
    const correction = action === "reject" && values.draft
      ? (await listCorrections(root, workspace)).find((item) => item.actionId === positionals[0]) : undefined;
    console.log(JSON.stringify(correction ? { ...result, correctionId: correction.id,
      ...await draftAfterCorrection(root, workspace, actor, correction.id) } : result));
    return;
  }
  if (argv[0] === "correction") {
    const action = argv[1];
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true,
      options: { root: { type: "string" }, workspace: { type: "string" }, accept: { type: "string" }, "held-out": { type: "string" },
        scope: { type: "string" }, text: { type: "string" } } });
    const factAction = action === "fact";
    if (!values.root || !values.workspace || !workspacePattern.test(values.workspace)
      || !["list", "show", "suggest", "draft", "drafts", "fact", "jobs"].includes(action)
      || (factAction ? !values.text || !["user", "workspace"].includes(values.scope ?? "") : values.scope !== undefined || values.text !== undefined)
      || (action === "draft" ? positionals.length < 1 || positionals.length > 10 : positionals.length !== (action === "list" || action === "jobs" ? 0 : 1))
      || (action !== "draft" && (values.accept !== undefined || values["held-out"] !== undefined))) {
      throw new ToolError("invalid_command", correctionUsage);
    }
    const actor = await authorizeSkillActor(values.root, values.workspace);
    const [root, workspace, id] = [values.root, values.workspace, positionals[0]];
    console.log(JSON.stringify(factAction ? await correctionToFact({ root, workspace, actor }, id, { scope: values.scope as "user" | "workspace", text: values.text! })
      : action === "list" ? await listCorrections(root, workspace)
      : action === "jobs" ? await listDraftingJobs(root, workspace)
      : action === "show" ? await showCorrection(root, workspace, id)
      : action === "suggest" ? await suggestVariations(root, workspace, actor, id)
      : action === "drafts" ? await listDrafts(root, workspace, { correctionId: id })
      : await draftFromCorrections(root, workspace, actor, positionals, {
        ...(values.accept ? { accept: values.accept.split(",").map((item) => item.trim()).filter(Boolean) } : {}),
        ...(values["held-out"] ? { heldOut: values["held-out"] } : {}) })));
    return;
  }
  if (argv[0] === "skill" && argv[1] === "health") {
    const { values } = parseArgs({ args: argv.slice(2), options: { root: { type: "string" }, workspace: { type: "string" } } });
    if (!values.root || !values.workspace || !workspacePattern.test(values.workspace)) throw new ToolError("invalid_command", skillUsage);
    await authorizeSkillActor(values.root, values.workspace);
    console.log(JSON.stringify(await skillHealth(values.root, values.workspace)));
    return;
  }
  if (argv[0] === "skill" && argv[1] === "threshold") {
    // Shows the workspace's automatic drafting threshold, or (reviewers) sets it: 0 turns automatic drafting off (#82).
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: { root: { type: "string" }, workspace: { type: "string" } } });
    if (!values.root || !values.workspace || !workspacePattern.test(values.workspace) || positionals.length > 1) throw new ToolError("invalid_command", skillUsage);
    const actor = await authorizeSkillActor(values.root, values.workspace);
    console.log(JSON.stringify(positionals.length
      ? await setDraftThreshold({ root: values.root, workspace: values.workspace, actor }, positionals[0])
      : { threshold: await draftThreshold(values.root, values.workspace) }));
    return;
  }
  if (argv[0] === "run" && argv[1] === "correct") {
    const { values, positionals } = parseArgs({ args: argv.slice(2), allowPositionals: true, options: {
      root: { type: "string" }, workspace: { type: "string" }, correction: { type: "string" }, "no-draft": { type: "boolean" } } });
    if (!values.root || !values.workspace || !workspacePattern.test(values.workspace) || positionals.length !== 1
      || values.correction === undefined) throw new ToolError("invalid_command", runUsage);
    const actor = await authorizeSkillActor(values.root, values.workspace);
    const correction = await correctRun(values.root, values.workspace, actor, positionals[0], values.correction);
    // "Correct this" always drafts (variations are suggested and dropped; `mivu correction draft --accept` drafts again with
    // them). --no-draft only records the correction.
    console.log(JSON.stringify(values["no-draft"]
      ? correction : { ...correction, ...await draftAfterCorrection(values.root, values.workspace, actor, correction.id) }));
    return;
  }
  if (argv[0] === "skill") {
    console.log(JSON.stringify(await skillCommand(argv.slice(1))));
    return;
  }
  if (argv[0] === "init") {
    await init(argv.slice(1));
    return;
  }
  if (argv[0] === "run") {
    const { values, positionals } = parseArgs({
      args: argv.slice(1), allowPositionals: true, options: { root: { type: "string" }, workspace: { type: "string" } },
    });
    if (!values.root || positionals.length !== 1 || !positionals[0].trim()) {
      throw new ToolError("invalid_command", runUsage);
    }
    if (values.workspace !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(values.workspace)) throw new ToolError("invalid_command", runUsage);
      const actor = await authorizeSkillActor(values.root, values.workspace);
      const trace = await runWorkspaceAgent(values.root, values.workspace, actor, positionals[0]);
      console.log(JSON.stringify(trace));
      if (trace.status === "failed") process.exitCode = 1;
      return;
    }
    const outcome = await runAgent(values.root, positionals[0]);
    console.log(JSON.stringify(outcome));
    if (outcome.status === "failed") process.exitCode = 1;
    return;
  }
  const [command, action, ...rest] = argv;
  if (command !== "tool" || action !== "call") {
    throw new ToolError("invalid_command", toolUsage);
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      root: { type: "string" },
      arg: { type: "string", multiple: true },
    },
  });
  if (!values.root || positionals.length !== 1) {
    throw new ToolError("invalid_command", toolUsage);
  }

  const args = new Map<string, string>();
  for (const entry of values.arg ?? []) {
    const separator = entry.indexOf("=");
    const name = entry.slice(0, separator);
    if (separator < 1 || args.has(name)) {
      throw new ToolError("invalid_arguments", "Use a unique name for each --arg key=value.");
    }
    args.set(name, entry.slice(separator + 1));
  }
  const result = await callHttpTool(values.root, positionals[0], args);
  console.log(JSON.stringify(result));
}

try {
  await main(Bun.argv.slice(2));
} catch (error) {
  const command = Bun.argv[2];
  const usage = command === "migrate" ? migrateUsage : command === "skill" ? skillUsage : command === "init" ? initUsage : command === "run" ? runUsage
    : command === "automation" ? automationUsage : command === "correction" ? correctionUsage : command === "action" ? actionUsage : command === "destination" ? destinationUsage : command === "memory" ? memoryUsage : toolUsage;
  const failure = error instanceof ToolError ? error : new ToolError("command_failed", usage);
  console.error(JSON.stringify({ error: failure.code, message: failure.message, status: failure.status }));
  process.exitCode = 1;
}
