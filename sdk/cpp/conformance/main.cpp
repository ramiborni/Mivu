// Protocol v1 conformance program for the C++ client. See sdk/README.md.
#include <cstdlib>
#include <functional>
#include <iostream>
#include <stdexcept>
#include <string>

#include "mivu/client.hpp"

namespace {

std::string env(const char* name) {
    const char* value = std::getenv(name);
    if (value == nullptr || *value == '\0') throw std::runtime_error(std::string(name) + " is required.");
    return value;
}

bool rejects(const std::function<void()>& action) {
    try {
        action();
    } catch (const mivu::Error&) {
        return false;
    } catch (const std::invalid_argument&) {
        return true;
    }
    return false;
}

nlohmann::json failure(const std::function<void()>& action) {
    try {
        action();
    } catch (const mivu::Error& error) {
        return {{"status", error.status()}, {"code", error.code()}};
    }
    throw std::runtime_error("The request unexpectedly succeeded.");
}

}  // namespace

int main() {
    try {
        const std::string workspace = env("MIVU_SDK_WORKSPACE");
        const mivu::Client client(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_TOKEN"));
        const auto args = nlohmann::json::parse(env("MIVU_SDK_ARGS")).get<std::map<std::string, std::string>>();

        nlohmann::json rejected = {
            {"origin", rejects([] { mivu::Client("http://example.com", "token"); })},
            {"token", rejects([] { mivu::Client(env("MIVU_SDK_ORIGIN"), "bad token"); })},
            {"workspace", rejects([&] { client.runs("../x"); })},
        };
        auto denied = failure([&] { client.runs(env("MIVU_SDK_OTHER_WORKSPACE")); });
        auto invalid = failure([&] { client.automation(workspace, "approve"); });
        auto workflow = client.run(workspace, mivu::RunRequest::workflow(env("MIVU_SDK_TOOL"), args));
        const mivu::Client reviewer(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_REVIEWER_TOKEN"));
        const std::string approve_id = env("MIVU_SDK_APPROVE_ACTION");
        const std::string reject_id = env("MIVU_SDK_REJECT_ACTION");
        nlohmann::json pending = nlohmann::json::array();
        for (const auto& action : client.actions(workspace, "pending")) pending.push_back(action.at("id"));
        nlohmann::json actions = nlohmann::json::object();
        actions["pending"] = pending;
        actions["shown"] = client.action(workspace, approve_id);
        actions["approved"] = client.approve_action(workspace, approve_id, "Approved by the SDK.");
        actions["rejected"] = client.reject_action(workspace, reject_id);
        actions["conflict"] = failure([&] { client.approve_action(workspace, reject_id); });
        actions["reconciled"] = reviewer.reconcile_action(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done");
        auto native = client.run(workspace, mivu::RunRequest::native(env("MIVU_SDK_QUESTION")));
        nlohmann::json ids = nlohmann::json::array();
        for (const auto& run : client.runs(workspace)) ids.push_back(run.id);

        nlohmann::json report = {
            {"health", client.health()},
            {"capabilities", client.capabilities()},
            {"rejected", rejected},
            {"denied", denied},
            {"invalid", invalid},
            {"workflow", workflow.raw},
            {"native", native.raw},
            {"runs", ids},
            {"automations", client.automation(workspace, "list")},
            {"actions", actions},
        };
        std::cout << report.dump() << std::endl;
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
