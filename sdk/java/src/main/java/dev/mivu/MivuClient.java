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
