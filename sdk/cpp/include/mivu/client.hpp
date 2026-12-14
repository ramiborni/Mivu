// Client for the Mivu v1 runtime API. See sdk/README.md for the protocol.
#pragma once

#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

namespace mivu {

/// A failure reported by the Mivu server, or a response that was not JSON.
class Error : public std::runtime_error {
public:
    Error(int status, std::string code, const std::string& message)
        : std::runtime_error(message), status_(status), code_(std::move(code)) {}
    int status() const noexcept { return status_; }
    const std::string& code() const noexcept { return code_; }

private:
    int status_;
    std::string code_;
};

/// One of workflow(), native() or external().
struct RunRequest {
    std::string mode;
    std::string tool;
    std::map<std::string, std::string> args;
    std::string question;

    /// Calls one approved tool with string arguments.
    static RunRequest workflow(std::string tool, std::map<std::string, std::string> args = {});
    /// Runs Mivu's agent with the workspace's promoted skills.
    static RunRequest native(std::string question);
    /// Hands the question to the server's configured external agent.
    static RunRequest external(std::string question);

    nlohmann::json to_json() const;
};

/// The server's record of one run. `raw` holds the full trace; `result` stays raw JSON.
struct RunTrace {
    std::string id;
    std::string workspace;
    std::string actor;
    std::string mode;
    std::string status;
    std::optional<std::string> tool;
    std::optional<std::string> question;
    std::optional<std::string> answer;
    std::optional<std::string> error;
    std::optional<int> http_status;
    nlohmann::json result;  // null when absent
    nlohmann::json raw;

    static RunTrace from_json(const nlohmann::json& value);
};

/// Talks to one Mivu server with one workspace bearer token.
/// Construction and workspace checks throw std::invalid_argument; server failures throw mivu::Error.
class Client {
public:
    /// Accepts an HTTPS origin, or an HTTP origin on a loopback address.
    Client(const std::string& origin, const std::string& token);

    /// Reports whether the server is up. Sends no credential.
    nlohmann::json health() const;
    /// Reports the protocol version and accepted run modes. Sends no credential.
    nlohmann::json capabilities() const;
    /// Starts a run in the workspace and waits for its trace.
    RunTrace run(const std::string& workspace, const RunRequest& request) const;
    /// Lists the workspace's run traces.
    std::vector<RunTrace> runs(const std::string& workspace) const;
    /// Performs an automation action. Pass no input for list, jobs and tick.
    nlohmann::json automation(const std::string& workspace, const std::string& action,
                              const std::optional<std::string>& input = std::nullopt) const;

    /// Lists the workspace's pending actions, optionally only those in one state.
    nlohmann::json actions(const std::string& workspace,
                           const std::optional<std::string>& state = std::nullopt) const;
    /// Shows one pending action.
    nlohmann::json action(const std::string& workspace, const std::string& id) const;
    /// Approves a pending action, which sends its request.
    nlohmann::json approve_action(const std::string& workspace, const std::string& id,
                                  const std::optional<std::string>& note = std::nullopt) const;
    /// Rejects a pending action.
    nlohmann::json reject_action(const std::string& workspace, const std::string& id,
                                 const std::optional<std::string>& note = std::nullopt) const;
    /// Rules an uncertain action "done" or "not_done", optionally after calling a read operation.
    nlohmann::json reconcile_action(const std::string& workspace, const std::string& id, const std::string& outcome,
                                    const std::optional<std::string>& check = std::nullopt) const;

    /// Rejects a pending action with a note, a corrected body and the draft flag, which records a correction.
    /// With judge (a note and no corrected body) the note becomes the rubric for the write's content.
    nlohmann::json reject_action_with(const std::string& workspace, const std::string& id,
                                      const std::optional<std::string>& note,
                                      const std::optional<nlohmann::json>& suggested_body, bool draft = false,
                                      bool judge = false) const;

    /// Proposes "<question> every <n> minutes" with the writes it may propose.
    nlohmann::json propose_automation(const std::string& workspace, const std::string& input,
                                      const std::optional<std::vector<std::string>>& writes = std::nullopt) const;
    /// Replaces a schedule's write allowlist; it returns to draft until a reviewer activates it.
    nlohmann::json allow_automation(const std::string& workspace, const std::string& id,
                                    const std::vector<std::string>& writes) const;
    /// Runs one job of an active schedule now, for its owner or a reviewer; a draft or paused one is refused
    /// with automation_not_active.
    nlohmann::json run_automation(const std::string& workspace, const std::string& id) const;
    /// Proposes a schedule's destination; nullopt means the local fixture. It applies when a reviewer activates.
    nlohmann::json route_automation(const std::string& workspace, const std::string& id,
                                    const std::optional<std::string>& destination) const;

    /// Records "correct this" on a run. Unless draft is false, the server also drafts a skill.
    nlohmann::json correct_run(const std::string& workspace, const std::string& run_id, const std::string& correction,
                               std::optional<bool> draft = std::nullopt) const;
    /// Lists the workspace's corrections.
    nlohmann::json corrections(const std::string& workspace) const;
    /// Shows one correction.
    nlohmann::json correction(const std::string& workspace, const std::string& id) const;
    /// Suggests variations of a correction's case.
    nlohmann::json suggest_correction(const std::string& workspace, const std::string& id) const;
    /// Drafts a skill from a correction, keeping the accepted variation IDs.
    nlohmann::json draft_correction(const std::string& workspace, const std::string& id,
                                    const std::optional<std::vector<std::string>>& accept = std::nullopt) const;
    /// Lists the drafts made from a correction.
    nlohmann::json correction_drafts(const std::string& workspace, const std::string& id) const;
    /// Reports each promoted skill's recent corrections and rejections.
    nlohmann::json skill_health(const std::string& workspace) const;
    /// Keeps or removes a highlighted value on a skill proposal. Reviewers only.
    nlohmann::json resolve_highlight(const std::string& workspace, const std::string& proposal_id,
                                     const std::string& highlight_id, const std::string& decision) const;

    /// Lists the workspace's webhook destinations. Reviewers only.
    nlohmann::json destinations(const std::string& workspace) const;
    /// Adds a webhook destination; the reply carries its signing secret.
    nlohmann::json add_destination(const std::string& workspace, const std::string& name, const std::string& url,
                                   const std::optional<std::vector<std::string>>& events = std::nullopt,
                                   bool allow_private = false) const;
    /// Removes a webhook destination.
    nlohmann::json remove_destination(const std::string& workspace, const std::string& name) const;
    /// Replaces a destination's signing secret; the old one keeps signing for 24 hours.
    nlohmann::json rotate_destination(const std::string& workspace, const std::string& name) const;

    const std::string& origin() const noexcept { return origin_; }

private:
    nlohmann::json send(const std::string& method, const std::string& path, const nlohmann::json* payload,
                        bool authenticated) const;
    nlohmann::json decide(const std::string& workspace, const std::string& id, const std::string& verb,
                          const std::optional<std::string>& note) const;

    std::string origin_;
    std::string token_;
};

}  // namespace mivu
