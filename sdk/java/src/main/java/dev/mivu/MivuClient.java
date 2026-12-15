package dev.mivu;

import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Client for the Mivu v1 runtime API. See sdk/README.md for the protocol.
 * Responses are returned as parsed JSON: objects are {@code Map<String, Object>} and arrays are {@code List<Object>}.
 */
public final class MivuClient {
    private static final Pattern TOKEN = Pattern.compile("[!-~]+");
    private static final Pattern WORKSPACE = Pattern.compile("[A-Za-z0-9][A-Za-z0-9_-]{0,63}");
    private static final Set<String> LOOPBACK = Set.of("127.0.0.1", "localhost", "[::1]", "::1");
    private static final Duration TIMEOUT = Duration.ofSeconds(90);

    private final String origin;
    private final String token;
    private final HttpClient http;

    /** Accepts an HTTPS origin, or an HTTP origin on a loopback address. Throws IllegalArgumentException otherwise. */
    public MivuClient(String origin, String token) {
        this.origin = parseOrigin(origin);
        if (token == null || !TOKEN.matcher(token).matches()) {
            throw new IllegalArgumentException("Supply a workspace bearer token without whitespace.");
        }
        this.token = token;
        this.http = HttpClient.newBuilder()
                .followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(TIMEOUT)
                .build();
    }

    private static String parseOrigin(String origin) {
        String problem = "Use an HTTPS origin or a loopback HTTP origin.";
        if (origin == null) throw new IllegalArgumentException(problem);
        URI uri;
        try {
            uri = new URI(origin);
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException(problem);
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        String path = uri.getRawPath();
        boolean secure = "https".equals(scheme);
        boolean loopback = "http".equals(scheme) && host != null && LOOPBACK.contains(host);
        if (uri.isOpaque() || host == null || host.isEmpty() || !(secure || loopback) || uri.getRawUserInfo() != null
                || (path != null && !path.isEmpty() && !path.equals("/")) || uri.getRawQuery() != null
                || uri.getRawFragment() != null || origin.contains("?") || origin.contains("#")) {
            throw new IllegalArgumentException(problem);
        }
        return scheme + "://" + host + (uri.getPort() >= 0 ? ":" + uri.getPort() : "");
    }

    /** Builds a workflow run request that calls one approved tool with string arguments. */
    public static Map<String, Object> workflow(String tool, Map<String, String> args) {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("mode", "workflow");
        request.put("tool", tool);
        request.put("args", args == null ? Map.of() : args);
        return request;
    }

    /** Builds a native run request that runs Mivu's agent with the workspace's promoted skills. */
    public static Map<String, Object> nativeRun(String question) {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("mode", "native");
        request.put("question", question);
        return request;
    }

    /** Builds an external run request that hands the question to the configured external agent. */
    public static Map<String, Object> external(String question) {
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("mode", "external");
        request.put("question", question);
        return request;
    }

    /** Reports whether the server is up. Sends no credential. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> health() {
        return (Map<String, Object>) object(send("GET", "/v1/health", null, false));
    }

    /** Reports the protocol version and accepted run modes. Sends no credential. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> capabilities() {
        return (Map<String, Object>) object(send("GET", "/v1/capabilities", null, false));
    }

    /** Starts a run in the workspace and waits for its trace. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> run(String workspace, Map<String, Object> request) {
        return (Map<String, Object>) object(send("POST", workspacePath(workspace, "runs"), request, true));
    }

    /** Lists the workspace's run traces. */
    @SuppressWarnings("unchecked")
    public List<Map<String, Object>> runs(String workspace) {
        Object value = send("GET", workspacePath(workspace, "runs"), null, true);
        if (!(value instanceof List)) throw invalid(200);
        List<Map<String, Object>> traces = new ArrayList<>();
        for (Object item : (List<Object>) value) {
            if (!(item instanceof Map)) throw invalid(200);
            traces.add((Map<String, Object>) item);
        }
        return traces;
    }

    /** Performs an automation action with no input (list, jobs, tick). */
    public Object automation(String workspace, String action) {
        return automation(workspace, action, null);
    }

    /** Performs an automation action. Pass null input for list, jobs and tick. */
    public Object automation(String workspace, String action, String input) {
        String path = workspacePath(workspace, "automation");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("action", action);
        if (input != null) body.put("input", input);
        return send("POST", path, body, true);
    }

    /** Lists all of the workspace's pending actions. */
    public List<Map<String, Object>> actions(String workspace) {
        return actions(workspace, null);
    }

    /** Lists the workspace's pending actions in one state, or all of them when state is null. */
    @SuppressWarnings("unchecked")
    public List<Map<String, Object>> actions(String workspace, String state) {
        String path = workspacePath(workspace, "actions") + (state == null ? "" : "?state=" + encode(state));
        Object value = send("GET", path, null, true);
        if (!(value instanceof List)) throw invalid(200);
        List<Map<String, Object>> actions = new ArrayList<>();
        for (Object item : (List<Object>) value) {
            if (!(item instanceof Map)) throw invalid(200);
            actions.add((Map<String, Object>) item);
        }
        return actions;
    }

    /** Shows one pending action. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> action(String workspace, String id) {
        return (Map<String, Object>) object(send("GET", actionPath(workspace, id), null, true));
    }

    /** Approves a pending action, which sends its request. */
    public Map<String, Object> approveAction(String workspace, String id) {
        return approveAction(workspace, id, null);
    }

    /** Approves a pending action with a note, or none when note is null. */
    public Map<String, Object> approveAction(String workspace, String id, String note) {
        return decide(workspace, id, "approve", note);
    }

    /** Rejects a pending action. */
    public Map<String, Object> rejectAction(String workspace, String id) {
        return rejectAction(workspace, id, null);
    }

    /** Rejects a pending action with a note, or none when note is null. */
    public Map<String, Object> rejectAction(String workspace, String id, String note) {
        return decide(workspace, id, "reject", note);
    }

    /**
     * Rejects a pending action with a note, a corrected body and the draft flag, which records a correction.
     * Pass null for no note or no suggested body.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> rejectAction(String workspace, String id, String note, Object suggestedBody, boolean draft) {
        return rejectAction(workspace, id, note, suggestedBody, draft, false);
    }

    /**
     * Rejects a pending action as above; with judge (a note and no suggested body) the note becomes the rubric for
     * the write's content.
     */
    @SuppressWarnings("unchecked")
    public Map<String, Object> rejectAction(String workspace, String id, String note, Object suggestedBody, boolean draft,
                                            boolean judge) {
        Map<String, Object> body = new LinkedHashMap<>();
        if (note != null) body.put("note", note);
        if (suggestedBody != null) body.put("suggestedBody", suggestedBody);
        if (draft) body.put("draft", true);
        if (judge) body.put("judge", true);
        return (Map<String, Object>) object(send("POST", actionPath(workspace, id) + "/reject", body, true));
    }

    /** Proposes "&lt;question&gt; every &lt;n&gt; minutes" with the writes it may propose, or none when writes is null. */
    public Object proposeAutomation(String workspace, String input, List<String> writes) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("action", "propose");
        body.put("input", input);
        if (writes != null) body.put("writes", writes);
        return send("POST", workspacePath(workspace, "automation"), body, true);
    }

    /** Replaces a schedule's write allowlist; it returns to draft until a reviewer activates it. */
    public Object allowAutomation(String workspace, String id, List<String> writes) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("action", "allow");
        body.put("input", id);
        body.put("writes", writes == null ? List.of() : writes);
        return send("POST", workspacePath(workspace, "automation"), body, true);
    }

    /** Runs one job of an active schedule now, for its owner or a reviewer; a draft or paused one is refused with automation_not_active. */
    public Object runAutomation(String workspace, String id) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("action", "run");
        body.put("input", id);
        return send("POST", workspacePath(workspace, "automation"), body, true);
    }

    /** Proposes a schedule's destination; null means the local fixture. It applies when a reviewer activates. */
    public Object routeAutomation(String workspace, String id, String destination) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("action", "route");
        body.put("input", id);
        body.put("destination", destination);
        return send("POST", workspacePath(workspace, "automation"), body, true);
    }

    /** Records "correct this" on a run. Unless draft is false, the server also drafts a skill; null leaves the default. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> correctRun(String workspace, String runId, String correction, Boolean draft) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("correction", correction);
        if (draft != null) body.put("draft", draft);
        return (Map<String, Object>) object(send("POST", subPath(workspace, "runs", runId) + "/correct", body, true));
    }

    /** Lists the workspace's corrections. */
    public List<Map<String, Object>> corrections(String workspace) {
        return list(send("GET", workspacePath(workspace, "corrections"), null, true));
    }

    /** Shows one correction. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> correction(String workspace, String id) {
        return (Map<String, Object>) object(send("GET", subPath(workspace, "corrections", id), null, true));
    }

    /** Suggests variations of a correction's case. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> suggestCorrection(String workspace, String id) {
        return (Map<String, Object>) object(send("POST", subPath(workspace, "corrections", id) + "/suggest", new LinkedHashMap<>(), true));
    }

    /** Drafts a skill from a correction, keeping the accepted variation IDs, or none when accept is null. */
    public Map<String, Object> draftCorrection(String workspace, String id, List<String> accept) {
        return draftCorrection(workspace, id, accept, null);
    }

    /** Drafts a skill from a correction together with other corrections on the same skill revision, unless with is null. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> draftCorrection(String workspace, String id, List<String> accept, List<String> with) {
        Map<String, Object> body = new LinkedHashMap<>();
        if (accept != null) body.put("accept", accept);
        if (with != null) body.put("with", with);
        return (Map<String, Object>) object(send("POST", subPath(workspace, "corrections", id) + "/draft", body, true));
    }

    /** Turns a correction into a fact: a user fact about the run's requester, or (reviewers) a workspace fact. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> correctionToFact(String workspace, String id, String scope, String text) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("scope", scope);
        body.put("text", text);
        return (Map<String, Object>) object(send("POST", subPath(workspace, "corrections", id) + "/fact", body, true));
    }

    /** Lists the facts the caller may see, newest first; by default proposed and confirmed ones. */
    public List<Map<String, Object>> memory(String workspace) {
        return memory(workspace, null, null, null);
    }

    /** Lists facts filtered by scope ("user" or "workspace"), user and state (or "all"); null leaves a filter out. */
    public List<Map<String, Object>> memory(String workspace, String scope, String user, String state) {
        List<String> query = new ArrayList<>();
        if (scope != null) query.add("scope=" + encode(scope));
        if (user != null) query.add("user=" + encode(user));
        if (state != null) query.add("state=" + encode(state));
        String path = workspacePath(workspace, "memory") + (query.isEmpty() ? "" : "?" + String.join("&", query));
        return list(send("GET", path, null, true));
    }

    /** Adds a fact about the caller or the workspace; it is confirmed at once when the caller may confirm it. */
    public Map<String, Object> addFact(String workspace, String scope, String text) {
        return addFact(workspace, scope, text, null);
    }

    /** Adds a fact about a user (reviewers may name another user), or a workspace fact when user is null. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> addFact(String workspace, String scope, String text, String user) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("scope", scope);
        body.put("text", text);
        if (user != null) body.put("user", user);
        return (Map<String, Object>) object(send("POST", workspacePath(workspace, "memory"), body, true));
    }

    /** Shows one fact with its history. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> fact(String workspace, String id) {
        return (Map<String, Object>) object(send("GET", subPath(workspace, "memory", id), null, true));
    }

    /** Confirms a proposed fact. */
    public Map<String, Object> confirmFact(String workspace, String id) {
        return factVerb(workspace, id, "confirm", new LinkedHashMap<>());
    }

    /** Rejects a proposed fact. */
    public Map<String, Object> rejectFact(String workspace, String id) {
        return factVerb(workspace, id, "reject", new LinkedHashMap<>());
    }

    /** Removes a fact from use, keeping its history. */
    public Map<String, Object> removeFact(String workspace, String id) {
        return factVerb(workspace, id, "remove", new LinkedHashMap<>());
    }

    /** Changes a fact's text. */
    public Map<String, Object> editFact(String workspace, String id, String text) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("text", text);
        return factVerb(workspace, id, "edit", body);
    }

    /** Keeps or removes a highlighted value on a proposed fact. */
    public Map<String, Object> resolveFactHighlight(String workspace, String id, String highlightId, String decision) {
        if (highlightId == null) throw new IllegalArgumentException("Supply a highlight ID.");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("decision", decision);
        return factVerb(workspace, id, "highlights/" + encode(highlightId), body);
    }

    /** Erases every fact about a user, history included. The user or a reviewer. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> eraseUserFacts(String workspace, String userId) {
        return (Map<String, Object>) object(send("DELETE", subPath(workspace, "memory/users", userId), null, true));
    }

    /** Reads the workspace's drafting threshold. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> draftThreshold(String workspace) {
        return (Map<String, Object>) object(send("GET", workspacePath(workspace, "skills/threshold"), null, true));
    }

    /** Sets the drafting threshold, a whole number from 0 (off) to 20. Reviewers only. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> setDraftThreshold(String workspace, long threshold) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("threshold", threshold);
        return (Map<String, Object>) object(send("POST", workspacePath(workspace, "skills/threshold"), body, true));
    }

    /** Lists the workspace's automatic drafting jobs. */
    public List<Map<String, Object>> draftingJobs(String workspace) {
        return list(send("GET", workspacePath(workspace, "drafting-jobs"), null, true));
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> factVerb(String workspace, String id, String verb, Map<String, Object> body) {
        return (Map<String, Object>) object(send("POST", subPath(workspace, "memory", id) + "/" + verb, body, true));
    }

    /** Lists the drafts made from a correction. */
    public List<Map<String, Object>> correctionDrafts(String workspace, String id) {
        return list(send("GET", subPath(workspace, "corrections", id) + "/drafts", null, true));
    }

    /** Reports each promoted skill's recent corrections and rejections. */
    public List<Map<String, Object>> skillHealth(String workspace) {
        return list(send("GET", workspacePath(workspace, "skills") + "/health", null, true));
    }

    /** Keeps or removes a highlighted value on a skill proposal. Reviewers only. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> resolveHighlight(String workspace, String proposalId, String highlightId, String decision) {
        if (highlightId == null) throw new IllegalArgumentException("Supply a highlight ID.");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("decision", decision);
        String path = subPath(workspace, "skills", proposalId) + "/highlights/" + encode(highlightId);
        return (Map<String, Object>) object(send("POST", path, body, true));
    }

    /** Lists the workspace's webhook destinations. Reviewers only. */
    public List<Map<String, Object>> destinations(String workspace) {
        return list(send("GET", workspacePath(workspace, "destinations"), null, true));
    }

    /** Adds a webhook destination; the reply carries its signing secret. Pass null events for the default. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> addDestination(String workspace, String name, String url, List<String> events, boolean allowPrivate) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("name", name);
        body.put("url", url);
        if (events != null) body.put("events", events);
        if (allowPrivate) body.put("allowPrivate", true);
        return (Map<String, Object>) object(send("POST", workspacePath(workspace, "destinations"), body, true));
    }

    /** Removes a webhook destination. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> removeDestination(String workspace, String name) {
        return (Map<String, Object>) object(send("DELETE", subPath(workspace, "destinations", name), null, true));
    }

    /** Replaces a destination's signing secret; the old one keeps signing for 24 hours. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> rotateDestination(String workspace, String name) {
        return (Map<String, Object>) object(send("POST", subPath(workspace, "destinations", name) + "/rotate", new LinkedHashMap<>(), true));
    }

    private static String subPath(String workspace, String resource, String id) {
        if (id == null) throw new IllegalArgumentException("Supply an ID.");
        return workspacePath(workspace, resource) + "/" + encode(id);
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> list(Object value) {
        if (!(value instanceof List)) throw invalid(200);
        List<Map<String, Object>> items = new ArrayList<>();
        for (Object item : (List<Object>) value) {
            if (!(item instanceof Map)) throw invalid(200);
            items.add((Map<String, Object>) item);
        }
        return items;
    }

    /** Rules an uncertain action "done" or "not_done". */
    public Map<String, Object> reconcileAction(String workspace, String id, String outcome) {
        return reconcileAction(workspace, id, outcome, null);
    }

    /** Rules an uncertain action "done" or "not_done" after calling the named read operation, unless check is null. */
    @SuppressWarnings("unchecked")
    public Map<String, Object> reconcileAction(String workspace, String id, String outcome, String check) {
        String path = actionPath(workspace, id) + "/reconcile";
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("outcome", outcome);
        if (check != null) body.put("check", check);
        return (Map<String, Object>) object(send("POST", path, body, true));
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> decide(String workspace, String id, String verb, String note) {
        String path = actionPath(workspace, id) + "/" + verb;
        Map<String, Object> body = new LinkedHashMap<>();
        if (note != null) body.put("note", note);
        return (Map<String, Object>) object(send("POST", path, body, true));
    }

    private static String actionPath(String workspace, String id) {
        if (id == null) throw new IllegalArgumentException("Supply a pending action ID.");
        return workspacePath(workspace, "actions") + "/" + encode(id);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String workspacePath(String workspace, String resource) {
        if (workspace == null || !WORKSPACE.matcher(workspace).matches()) {
            throw new IllegalArgumentException("Invalid workspace ID.");
        }
        return "/v1/workspaces/" + workspace + "/" + resource;
    }

    private static Object object(Object value) {
        if (!(value instanceof Map)) throw invalid(200);
        return value;
    }

    private static MivuClientException invalid(int status) {
        return new MivuClientException(status, "invalid_response", "Mivu returned invalid JSON.");
    }

    private Object send(String method, String path, Object payload, boolean authenticated) {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(origin + path))
                .timeout(TIMEOUT)
                .header("Accept", "application/json");
        if (payload != null) {
            builder.header("Content-Type", "application/json");
            builder.method(method, HttpRequest.BodyPublishers.ofString(Json.write(payload), StandardCharsets.UTF_8));
        } else {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        }
        if (authenticated) builder.header("Authorization", "Bearer " + token);

        HttpResponse<String> response;
        try {
            response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new java.io.UncheckedIOException(e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted while waiting for Mivu.", e);
        }
        int status = response.statusCode();
        Object body;
        try {
            body = Json.parse(response.body());
        } catch (IllegalArgumentException e) {
            throw invalid(status);
        }
        if (status < 200 || status > 299) {
            String code = "request_failed";
            String message = "Mivu request failed.";
            if (body instanceof Map) {
                Object error = ((Map<?, ?>) body).get("error");
                Object text = ((Map<?, ?>) body).get("message");
                if (error instanceof String && !((String) error).isEmpty()) code = (String) error;
                if (text instanceof String && !((String) text).isEmpty()) message = (String) text;
            }
            throw new MivuClientException(status, code, message);
        }
        return body;
    }
}
