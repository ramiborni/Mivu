// Protocol v1 conformance program for the Java client. See sdk/README.md.
import dev.mivu.Json;
import dev.mivu.MivuClient;
import dev.mivu.MivuClientException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class Conformance {
    private static String env(String name) {
        String value = System.getenv(name);
        if (value == null || value.isEmpty()) throw new IllegalStateException(name + " is required.");
        return value;
    }

    private static boolean rejects(Runnable action) {
        try {
            action.run();
        } catch (MivuClientException e) {
            return false;
        } catch (IllegalArgumentException e) {
            return true;
        }
        return false;
    }

    private static Map<String, Object> failure(Runnable action) {
        try {
            action.run();
        } catch (MivuClientException e) {
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("status", e.status());
            result.put("code", e.code());
            return result;
        }
        throw new IllegalStateException("The request unexpectedly succeeded.");
    }

    @SuppressWarnings("unchecked")
    public static void main(String[] argv) {
        String workspace = env("MIVU_SDK_WORKSPACE");
        MivuClient client = new MivuClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_TOKEN"));
        Map<String, String> args = new LinkedHashMap<>();
        for (Map.Entry<String, Object> entry : ((Map<String, Object>) Json.parse(env("MIVU_SDK_ARGS"))).entrySet()) {
            args.put(entry.getKey(), String.valueOf(entry.getValue()));
        }

        Map<String, Object> rejected = new LinkedHashMap<>();
        rejected.put("origin", rejects(() -> new MivuClient("http://example.com", "token")));
        rejected.put("token", rejects(() -> new MivuClient(env("MIVU_SDK_ORIGIN"), "bad token")));
        rejected.put("workspace", rejects(() -> client.runs("../x")));
        Map<String, Object> denied = failure(() -> client.runs(env("MIVU_SDK_OTHER_WORKSPACE")));
        Map<String, Object> invalid = failure(() -> client.automation(workspace, "approve"));
        Map<String, Object> workflow = client.run(workspace, MivuClient.workflow(env("MIVU_SDK_TOOL"), args));
        MivuClient reviewer = new MivuClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_REVIEWER_TOKEN"));
        String approveId = env("MIVU_SDK_APPROVE_ACTION");
        String rejectId = env("MIVU_SDK_REJECT_ACTION");
        List<Object> pending = new ArrayList<>();
        for (Map<String, Object> action : client.actions(workspace, "pending")) pending.add(action.get("id"));
        Map<String, Object> actions = new LinkedHashMap<>();
        actions.put("pending", pending);
        actions.put("shown", client.action(workspace, approveId));
        actions.put("approved", client.approveAction(workspace, approveId, "Approved by the SDK."));
        actions.put("rejected", client.rejectAction(workspace, rejectId, "Mention the caller.",
                Map.of("text", "Customer called about ord-100."), false));
        actions.put("conflict", failure(() -> client.approveAction(workspace, rejectId)));
        actions.put("judged", failure(() -> client.rejectAction(workspace, rejectId, null, null, false, true)));
        actions.put("reconciled", reviewer.reconcileAction(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done"));
        Map<String, Object> corrected = client.correctRun(workspace, (String) workflow.get("id"), "Mention the carrier.", false);
        String correctedId = (String) corrected.get("id");
        List<Object> correctionIds = new ArrayList<>();
        Map<String, Object> rejection = null;
        for (Map<String, Object> item : client.corrections(workspace)) {
            correctionIds.add(item.get("id"));
            if (rejectId.equals(item.get("actionId"))) rejection = item;
        }
        String rejectionId = (String) rejection.get("id");
        Map<String, Object> learning = new LinkedHashMap<>();
        learning.put("corrected", corrected);
        learning.put("corrections", correctionIds);
        learning.put("shown", client.correction(workspace, correctedId));
        learning.put("drafts", client.correctionDrafts(workspace, correctedId));
        learning.put("rejection", rejection);
        learning.put("suggest", failure(() -> client.suggestCorrection(workspace, rejectionId)));
        learning.put("draft", failure(() -> client.draftCorrection(workspace, rejectionId, null)));
        learning.put("health", client.skillHealth(workspace));
        learning.put("highlight", failure(() -> reviewer.resolveHighlight(workspace, "missing", "h1", "keep")));
        learning.put("draftWith", failure(() -> client.draftCorrection(workspace, rejectionId, null, List.of(correctedId))));

        String name = env("MIVU_SDK_DESTINATION");
        Map<String, Object> addedFact = client.addFact(workspace, "user", "Prefers updates by email (" + name + ").");
        String addedFactId = (String) addedFact.get("id");
        Map<String, Object> proposedFact = client.addFact(workspace, "workspace", "Orders ship from Tunis (" + name + ").");
        String proposedFactId = (String) proposedFact.get("id");
        Map<String, Object> declinedFact = client.addFact(workspace, "workspace", "Orders ship from Sfax (" + name + ").");
        List<Object> factIds = new ArrayList<>();
        for (Map<String, Object> item : client.memory(workspace, "user", "operator-a", null)) factIds.add(item.get("id"));
        Map<String, Object> memory = new LinkedHashMap<>();
        memory.put("added", addedFact);
        memory.put("listed", factIds);
        memory.put("edited", client.editFact(workspace, addedFactId, "Prefers updates by email in English (" + name + ")."));
        memory.put("history", client.fact(workspace, addedFactId));
        memory.put("notProposed", failure(() -> client.confirmFact(workspace, addedFactId)));
        memory.put("highlight", failure(() -> client.resolveFactHighlight(workspace, addedFactId, "h1", "keep")));
        memory.put("denied", failure(() -> client.addFact(workspace, "user", "Prefers phone calls.", "reviewer-a")));
        memory.put("missing", failure(() -> client.fact(workspace, "fact-missing")));
        memory.put("proposed", proposedFact);
        memory.put("confirmed", reviewer.confirmFact(workspace, proposedFactId));
        memory.put("removed", reviewer.removeFact(workspace, proposedFactId));
        memory.put("rejected", reviewer.rejectFact(workspace, (String) declinedFact.get("id")));
        memory.put("fromCorrection", client.correctionToFact(workspace, correctedId, "user", "Wants the carrier named (" + name + ")."));
        memory.put("erased", client.eraseUserFacts(workspace, "operator-a"));
        long threshold = ((Number) client.draftThreshold(workspace).get("threshold")).longValue();
        Map<String, Object> drafting = new LinkedHashMap<>();
        drafting.put("threshold", threshold);
        drafting.put("set", reviewer.setDraftThreshold(workspace, threshold));
        drafting.put("refused", failure(() -> client.setDraftThreshold(workspace, threshold)));
        drafting.put("jobs", client.draftingJobs(workspace));
        String hook = "https://hooks.example.com/mivu";
        Map<String, Object> added = reviewer.addDestination(workspace, name, hook, List.of("notification.approved", "action.waiting", "skill.drafted"), false);
        Map<String, Object> exists = failure(() -> reviewer.addDestination(workspace, name, hook, null, false));
        List<Object> listed = new ArrayList<>();
        for (Map<String, Object> item : reviewer.destinations(workspace)) listed.add(item.get("name"));
        Map<String, Object> rotated = reviewer.rotateDestination(workspace, name);
        Map<String, Object> proposed = (Map<String, Object>) client.proposeAutomation(workspace,
                "What is the status of order ord-100? every 60 minutes", List.of("noteCreate"));
        String proposedId = (String) proposed.get("id");
        Map<String, Object> automation = new LinkedHashMap<>();
        automation.put("proposed", proposed);
        automation.put("routed", client.routeAutomation(workspace, proposedId, name));
        automation.put("allowed", reviewer.allowAutomation(workspace, proposedId, List.of("noteCreate")));
        automation.put("notActive", failure(() -> client.runAutomation(workspace, proposedId)));
        automation.put("activated", reviewer.automation(workspace, "activate", proposedId));
        automation.put("notPaused", failure(() -> reviewer.automation(workspace, "resume", proposedId)));
        automation.put("ran", client.runAutomation(workspace, proposedId));
        for (Object item : (List<Object>) client.automation(workspace, "list")) {
            if (proposedId.equals(((Map<String, Object>) item).get("id"))) automation.put("listed", item);
        }
        Map<String, Object> destinations = new LinkedHashMap<>();
        destinations.put("added", added);
        destinations.put("exists", exists);
        destinations.put("listed", listed);
        destinations.put("rotated", rotated);
        destinations.put("removed", reviewer.removeDestination(workspace, name));
        Map<String, Object> nativeRun = client.run(workspace, MivuClient.nativeRun(env("MIVU_SDK_QUESTION")));
        List<Object> ids = new ArrayList<>();
        for (Map<String, Object> run : client.runs(workspace)) ids.add(run.get("id"));

        Map<String, Object> report = new LinkedHashMap<>();
        report.put("health", client.health());
        report.put("capabilities", client.capabilities());
        report.put("rejected", rejected);
        report.put("denied", denied);
        report.put("invalid", invalid);
        report.put("workflow", workflow);
        report.put("native", nativeRun);
        report.put("runs", ids);
        report.put("automations", client.automation(workspace, "list"));
        report.put("actions", actions);
        report.put("learning", learning);
        report.put("automation", automation);
        report.put("destinations", destinations);
        report.put("memory", memory);
        report.put("drafting", drafting);
        System.out.println(Json.write(report));
    }
}
