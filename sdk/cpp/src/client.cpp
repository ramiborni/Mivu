#include "mivu/client.hpp"

#include <curl/curl.h>

#include <cctype>
#include <memory>
#include <mutex>

namespace mivu {
namespace {

constexpr long kTimeoutSeconds = 90;

void global_init() {
    static std::once_flag once;
    std::call_once(once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });
}

bool valid_token(const std::string& token) {
    if (token.empty()) return false;
    for (unsigned char c : token) {
        if (c < '!' || c > '~') return false;
    }
    return true;
}

bool valid_workspace(const std::string& workspace) {
    if (workspace.empty() || workspace.size() > 64) return false;
    auto alnum = [](unsigned char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    };
    if (!alnum(static_cast<unsigned char>(workspace[0]))) return false;
    for (unsigned char c : workspace) {
        if (!alnum(c) && c != '_' && c != '-') return false;
    }
    return true;
}

std::string lower(std::string value) {
    for (auto& c : value) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return value;
}

std::string parse_origin(const std::string& origin) {
    const std::invalid_argument problem("Use an HTTPS origin or a loopback HTTP origin.");
    for (unsigned char c : origin) {
        if (c <= ' ' || c > '~' || c == '@' || c == '?' || c == '#' || c == '\\') throw problem;
    }
    auto separator = origin.find("://");
    if (separator == std::string::npos) throw problem;
    std::string scheme = lower(origin.substr(0, separator));
    std::string rest = origin.substr(separator + 3);
    if (!rest.empty() && rest.back() == '/') rest.pop_back();
    if (rest.empty() || rest.find('/') != std::string::npos) throw problem;

    std::string host;
    std::string port;
    if (rest[0] == '[') {
        auto close = rest.find(']');
        if (close == std::string::npos) throw problem;
        host = rest.substr(0, close + 1);
        std::string tail = rest.substr(close + 1);
        if (!tail.empty()) {
            if (tail[0] != ':') throw problem;
            port = tail.substr(1);
            if (port.empty()) throw problem;
        }
    } else {
        auto colon = rest.find(':');
        host = rest.substr(0, colon);
        if (colon != std::string::npos) {
            port = rest.substr(colon + 1);
            if (port.empty()) throw problem;
        }
    }
    host = lower(host);
    if (host.empty() || host == "[]") throw problem;
    if (port.size() > 5) throw problem;
    for (char c : port) {
        if (c < '0' || c > '9') throw problem;
    }
    if (!port.empty() && std::stol(port) > 65535) throw problem;

    bool secure = scheme == "https";
    bool loopback = scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "[::1]");
    if (!secure && !loopback) throw problem;
    return scheme + "://" + host + (port.empty() ? "" : ":" + port);
}

std::string workspace_path(const std::string& workspace, const std::string& resource) {
    if (!valid_workspace(workspace)) throw std::invalid_argument("Invalid workspace ID.");
    return "/v1/workspaces/" + workspace + "/" + resource;
}

std::string encode(const std::string& value) {
    static const char* hex = "0123456789ABCDEF";
    std::string out;
    for (unsigned char c : value) {
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' ||
            c == '.' || c == '~') {
            out.push_back(static_cast<char>(c));
        } else {
            out.push_back('%');
            out.push_back(hex[c >> 4]);
            out.push_back(hex[c & 15]);
        }
    }
    return out;
}

std::string action_path(const std::string& workspace, const std::string& id) {
    return workspace_path(workspace, "actions") + "/" + encode(id);
}

std::string sub_path(const std::string& workspace, const std::string& resource, const std::string& id) {
    return workspace_path(workspace, resource) + "/" + encode(id);
}

size_t collect(char* data, size_t size, size_t count, void* target) {
    static_cast<std::string*>(target)->append(data, size * count);
    return size * count;
}

std::optional<std::string> optional_string(const nlohmann::json& value, const char* key) {
    auto found = value.find(key);
    if (found == value.end() || !found->is_string()) return std::nullopt;
    return found->get<std::string>();
}

}  // namespace

RunRequest RunRequest::workflow(std::string tool, std::map<std::string, std::string> args) {
    RunRequest request;
    request.mode = "workflow";
    request.tool = std::move(tool);
    request.args = std::move(args);
    return request;
}

RunRequest RunRequest::native(std::string question) {
    RunRequest request;
    request.mode = "native";
    request.question = std::move(question);
    return request;
}

RunRequest RunRequest::external(std::string question) {
    RunRequest request;
    request.mode = "external";
    request.question = std::move(question);
    return request;
}

nlohmann::json RunRequest::to_json() const {
    nlohmann::json body = {{"mode", mode}};
    if (mode == "workflow") {
        body["tool"] = tool;
        body["args"] = nlohmann::json::object();
        for (const auto& [name, value] : args) body["args"][name] = value;
    } else {
        body["question"] = question;
    }
    return body;
}

RunTrace RunTrace::from_json(const nlohmann::json& value) {
    if (!value.is_object()) throw Error(200, "invalid_response", "Mivu returned invalid JSON.");
    RunTrace trace;
    trace.id = optional_string(value, "id").value_or("");
    trace.workspace = optional_string(value, "workspace").value_or("");
    trace.actor = optional_string(value, "actor").value_or("");
    trace.mode = optional_string(value, "mode").value_or("");
    trace.status = optional_string(value, "status").value_or("");
    trace.tool = optional_string(value, "tool");
    trace.question = optional_string(value, "question");
    trace.answer = optional_string(value, "answer");
    trace.error = optional_string(value, "error");
    auto http_status = value.find("httpStatus");
    if (http_status != value.end() && http_status->is_number_integer()) trace.http_status = http_status->get<int>();
    auto result = value.find("result");
    if (result != value.end()) trace.result = *result;
    trace.raw = value;
    return trace;
}

Client::Client(const std::string& origin, const std::string& token) : origin_(parse_origin(origin)) {
    if (!valid_token(token)) throw std::invalid_argument("Supply a workspace bearer token without whitespace.");
    token_ = token;
}

nlohmann::json Client::health() const { return send("GET", "/v1/health", nullptr, false); }

nlohmann::json Client::capabilities() const { return send("GET", "/v1/capabilities", nullptr, false); }

RunTrace Client::run(const std::string& workspace, const RunRequest& request) const {
    auto path = workspace_path(workspace, "runs");
    auto body = request.to_json();
    return RunTrace::from_json(send("POST", path, &body, true));
}

std::vector<RunTrace> Client::runs(const std::string& workspace) const {
    auto value = send("GET", workspace_path(workspace, "runs"), nullptr, true);
    if (!value.is_array()) throw Error(200, "invalid_response", "Mivu returned invalid JSON.");
    std::vector<RunTrace> traces;
    for (const auto& item : value) traces.push_back(RunTrace::from_json(item));
    return traces;
}

nlohmann::json Client::automation(const std::string& workspace, const std::string& action,
                                  const std::optional<std::string>& input) const {
    auto path = workspace_path(workspace, "automation");
    nlohmann::json body = {{"action", action}};
    if (input) body["input"] = *input;
    return send("POST", path, &body, true);
}

nlohmann::json Client::actions(const std::string& workspace, const std::optional<std::string>& state) const {
    auto path = workspace_path(workspace, "actions");
    if (state) path += "?state=" + encode(*state);
    auto value = send("GET", path, nullptr, true);
    if (!value.is_array()) throw Error(200, "invalid_response", "Mivu returned invalid JSON.");
    return value;
}

nlohmann::json Client::action(const std::string& workspace, const std::string& id) const {
    return send("GET", action_path(workspace, id), nullptr, true);
}

nlohmann::json Client::approve_action(const std::string& workspace, const std::string& id,
                                      const std::optional<std::string>& note) const {
    return decide(workspace, id, "approve", note);
}

nlohmann::json Client::reject_action(const std::string& workspace, const std::string& id,
                                     const std::optional<std::string>& note) const {
    return decide(workspace, id, "reject", note);
}

nlohmann::json Client::reconcile_action(const std::string& workspace, const std::string& id,
                                        const std::string& outcome, const std::optional<std::string>& check) const {
    auto path = action_path(workspace, id) + "/reconcile";
    nlohmann::json body = {{"outcome", outcome}};
    if (check) body["check"] = *check;
    return send("POST", path, &body, true);
}

nlohmann::json Client::reject_action_with(const std::string& workspace, const std::string& id,
                                          const std::optional<std::string>& note,
                                          const std::optional<nlohmann::json>& suggested_body, bool draft,
                                          bool judge) const {
    nlohmann::json body = nlohmann::json::object();
    if (note) body["note"] = *note;
    if (suggested_body) body["suggestedBody"] = *suggested_body;
    if (draft) body["draft"] = true;
    if (judge) body["judge"] = true;
    return send("POST", action_path(workspace, id) + "/reject", &body, true);
}

nlohmann::json Client::propose_automation(const std::string& workspace, const std::string& input,
                                          const std::optional<std::vector<std::string>>& writes) const {
    nlohmann::json body = {{"action", "propose"}, {"input", input}};
    if (writes) body["writes"] = *writes;
    return send("POST", workspace_path(workspace, "automation"), &body, true);
}

nlohmann::json Client::allow_automation(const std::string& workspace, const std::string& id,
                                        const std::vector<std::string>& writes) const {
    nlohmann::json body = {{"action", "allow"}, {"input", id}, {"writes", writes}};
    return send("POST", workspace_path(workspace, "automation"), &body, true);
}

nlohmann::json Client::run_automation(const std::string& workspace, const std::string& id) const {
    nlohmann::json body = {{"action", "run"}, {"input", id}};
    return send("POST", workspace_path(workspace, "automation"), &body, true);
}

nlohmann::json Client::route_automation(const std::string& workspace, const std::string& id,
                                        const std::optional<std::string>& destination) const {
    nlohmann::json body = {{"action", "route"}, {"input", id}};
    body["destination"] = destination ? nlohmann::json(*destination) : nlohmann::json(nullptr);
    return send("POST", workspace_path(workspace, "automation"), &body, true);
}

nlohmann::json Client::correct_run(const std::string& workspace, const std::string& run_id,
                                   const std::string& correction, std::optional<bool> draft) const {
    nlohmann::json body = {{"correction", correction}};
    if (draft) body["draft"] = *draft;
    return send("POST", sub_path(workspace, "runs", run_id) + "/correct", &body, true);
}

nlohmann::json Client::corrections(const std::string& workspace) const {
    return send("GET", workspace_path(workspace, "corrections"), nullptr, true);
}

nlohmann::json Client::correction(const std::string& workspace, const std::string& id) const {
    return send("GET", sub_path(workspace, "corrections", id), nullptr, true);
}

nlohmann::json Client::suggest_correction(const std::string& workspace, const std::string& id) const {
    nlohmann::json body = nlohmann::json::object();
    return send("POST", sub_path(workspace, "corrections", id) + "/suggest", &body, true);
}

nlohmann::json Client::draft_correction(const std::string& workspace, const std::string& id,
                                        const std::optional<std::vector<std::string>>& accept,
                                        const std::optional<std::vector<std::string>>& with_ids) const {
    nlohmann::json body = nlohmann::json::object();
    if (accept) body["accept"] = *accept;
    if (with_ids) body["with"] = *with_ids;
    return send("POST", sub_path(workspace, "corrections", id) + "/draft", &body, true);
}

nlohmann::json Client::correction_to_fact(const std::string& workspace, const std::string& id, const std::string& scope,
                                          const std::string& text) const {
    nlohmann::json body = {{"scope", scope}, {"text", text}};
    return send("POST", sub_path(workspace, "corrections", id) + "/fact", &body, true);
}

nlohmann::json Client::correction_drafts(const std::string& workspace, const std::string& id) const {
    return send("GET", sub_path(workspace, "corrections", id) + "/drafts", nullptr, true);
}

nlohmann::json Client::skill_health(const std::string& workspace) const {
    return send("GET", workspace_path(workspace, "skills") + "/health", nullptr, true);
}

nlohmann::json Client::resolve_highlight(const std::string& workspace, const std::string& proposal_id,
                                         const std::string& highlight_id, const std::string& decision) const {
    nlohmann::json body = {{"decision", decision}};
    return send("POST", sub_path(workspace, "skills", proposal_id) + "/highlights/" + encode(highlight_id), &body, true);
}

nlohmann::json Client::memory(const std::string& workspace, const std::optional<std::string>& scope,
                              const std::optional<std::string>& user, const std::optional<std::string>& state) const {
    std::string query;
    auto add = [&](const char* key, const std::optional<std::string>& value) {
        if (value) query += (query.empty() ? "?" : "&") + std::string(key) + "=" + encode(*value);
    };
    add("scope", scope);
    add("user", user);
    add("state", state);
    return send("GET", workspace_path(workspace, "memory") + query, nullptr, true);
}

nlohmann::json Client::add_fact(const std::string& workspace, const std::string& scope, const std::string& text,
                                const std::optional<std::string>& user) const {
    nlohmann::json body = {{"scope", scope}, {"text", text}};
    if (user) body["user"] = *user;
    return send("POST", workspace_path(workspace, "memory"), &body, true);
}

nlohmann::json Client::fact(const std::string& workspace, const std::string& id) const {
    return send("GET", sub_path(workspace, "memory", id), nullptr, true);
}

nlohmann::json Client::confirm_fact(const std::string& workspace, const std::string& id) const {
    nlohmann::json body = nlohmann::json::object();
    return send("POST", sub_path(workspace, "memory", id) + "/confirm", &body, true);
}

nlohmann::json Client::reject_fact(const std::string& workspace, const std::string& id) const {
    nlohmann::json body = nlohmann::json::object();
    return send("POST", sub_path(workspace, "memory", id) + "/reject", &body, true);
}

nlohmann::json Client::remove_fact(const std::string& workspace, const std::string& id) const {
    nlohmann::json body = nlohmann::json::object();
    return send("POST", sub_path(workspace, "memory", id) + "/remove", &body, true);
}

nlohmann::json Client::edit_fact(const std::string& workspace, const std::string& id, const std::string& text) const {
    nlohmann::json body = {{"text", text}};
    return send("POST", sub_path(workspace, "memory", id) + "/edit", &body, true);
}

nlohmann::json Client::resolve_fact_highlight(const std::string& workspace, const std::string& id,
                                              const std::string& highlight_id, const std::string& decision) const {
    nlohmann::json body = {{"decision", decision}};
    return send("POST", sub_path(workspace, "memory", id) + "/highlights/" + encode(highlight_id), &body, true);
}

nlohmann::json Client::erase_user_facts(const std::string& workspace, const std::string& user_id) const {
    return send("DELETE", workspace_path(workspace, "memory") + "/users/" + encode(user_id), nullptr, true);
}

nlohmann::json Client::draft_threshold(const std::string& workspace) const {
    return send("GET", workspace_path(workspace, "skills") + "/threshold", nullptr, true);
}

nlohmann::json Client::set_draft_threshold(const std::string& workspace, int threshold) const {
    nlohmann::json body = {{"threshold", threshold}};
    return send("POST", workspace_path(workspace, "skills") + "/threshold", &body, true);
}

nlohmann::json Client::drafting_jobs(const std::string& workspace) const {
    return send("GET", workspace_path(workspace, "drafting-jobs"), nullptr, true);
}

nlohmann::json Client::destinations(const std::string& workspace) const {
    return send("GET", workspace_path(workspace, "destinations"), nullptr, true);
}

nlohmann::json Client::add_destination(const std::string& workspace, const std::string& name, const std::string& url,
                                       const std::optional<std::vector<std::string>>& events,
                                       bool allow_private) const {
    nlohmann::json body = {{"name", name}, {"url", url}};
    if (events) body["events"] = *events;
    if (allow_private) body["allowPrivate"] = true;
    return send("POST", workspace_path(workspace, "destinations"), &body, true);
}

nlohmann::json Client::remove_destination(const std::string& workspace, const std::string& name) const {
    return send("DELETE", sub_path(workspace, "destinations", name), nullptr, true);
}

nlohmann::json Client::rotate_destination(const std::string& workspace, const std::string& name) const {
    nlohmann::json body = nlohmann::json::object();
    return send("POST", sub_path(workspace, "destinations", name) + "/rotate", &body, true);
}

nlohmann::json Client::decide(const std::string& workspace, const std::string& id, const std::string& verb,
                              const std::optional<std::string>& note) const {
    auto path = action_path(workspace, id) + "/" + verb;
    nlohmann::json body = nlohmann::json::object();
    if (note) body["note"] = *note;
    return send("POST", path, &body, true);
}

nlohmann::json Client::send(const std::string& method, const std::string& path, const nlohmann::json* payload,
                            bool authenticated) const {
    global_init();
    std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> curl(curl_easy_init(), &curl_easy_cleanup);
    if (!curl) throw std::runtime_error("Could not start libcurl.");

    struct curl_slist* raw_headers = nullptr;
    raw_headers = curl_slist_append(raw_headers, "Accept: application/json");
    std::string body;
    if (payload) {
        body = payload->dump();
        raw_headers = curl_slist_append(raw_headers, "Content-Type: application/json");
    }
    std::string authorization = "Authorization: Bearer " + token_;
    if (authenticated) raw_headers = curl_slist_append(raw_headers, authorization.c_str());
    std::unique_ptr<struct curl_slist, decltype(&curl_slist_free_all)> headers(raw_headers, &curl_slist_free_all);

    std::string url = origin_ + path;
    std::string response;
    CURL* handle = curl.get();
    curl_easy_setopt(handle, CURLOPT_URL, url.c_str());
    curl_easy_setopt(handle, CURLOPT_CUSTOMREQUEST, method.c_str());
    curl_easy_setopt(handle, CURLOPT_HTTPHEADER, headers.get());
    curl_easy_setopt(handle, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(handle, CURLOPT_TIMEOUT, kTimeoutSeconds);
    curl_easy_setopt(handle, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(handle, CURLOPT_WRITEFUNCTION, collect);
    curl_easy_setopt(handle, CURLOPT_WRITEDATA, &response);
    if (payload) {
        curl_easy_setopt(handle, CURLOPT_POSTFIELDS, body.c_str());
        curl_easy_setopt(handle, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(body.size()));
    }

    CURLcode code = curl_easy_perform(handle);
    if (code != CURLE_OK) throw std::runtime_error(std::string("Could not reach Mivu: ") + curl_easy_strerror(code));
    long status = 0;
    curl_easy_getinfo(handle, CURLINFO_RESPONSE_CODE, &status);

    nlohmann::json value = nlohmann::json::parse(response, nullptr, false);
    if (value.is_discarded()) throw Error(static_cast<int>(status), "invalid_response", "Mivu returned invalid JSON.");
    if (status < 200 || status > 299) {
        std::string error_code = "request_failed";
        std::string message = "Mivu request failed.";
        if (value.is_object()) {
            auto e = optional_string(value, "error");
            auto m = optional_string(value, "message");
            if (e && !e->empty()) error_code = *e;
            if (m && !m->empty()) message = *m;
        }
        throw Error(static_cast<int>(status), error_code, message);
    }
    return value;
}

}  // namespace mivu
