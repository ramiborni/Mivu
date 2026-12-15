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
        actions["rejected"] = client.reject_action_with(workspace, reject_id, std::string("Mention the caller."),
                                                        nlohmann::json{{"text", "Customer called about ord-100."}});
        actions["conflict"] = failure([&] { client.approve_action(workspace, reject_id); });
        actions["judged"] = failure([&] { client.reject_action_with(workspace, reject_id, std::nullopt, std::nullopt, false, true); });
        actions["reconciled"] = reviewer.reconcile_action(workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done");
        const auto corrected = client.correct_run(workspace, workflow.id, "Mention the carrier.", false);
        const std::string corrected_id = corrected.at("id").get<std::string>();
        const auto all = client.corrections(workspace);
        nlohmann::json rejection;
        nlohmann::json correction_ids = nlohmann::json::array();
        for (const auto& item : all) {
            correction_ids.push_back(item.at("id"));
            if (item.contains("actionId") && item.at("actionId") == reject_id) rejection = item;
        }
        const std::string rejection_id = rejection.at("id").get<std::string>();
        nlohmann::json learning = nlohmann::json::object();
        learning["corrected"] = corrected;
        learning["corrections"] = correction_ids;
        learning["shown"] = client.correction(workspace, corrected_id);
        learning["drafts"] = client.correction_drafts(workspace, corrected_id);
        learning["rejection"] = rejection;
        learning["suggest"] = failure([&] { client.suggest_correction(workspace, rejection_id); });
        learning["draft"] = failure([&] { client.draft_correction(workspace, rejection_id); });
        learning["health"] = client.skill_health(workspace);
        learning["highlight"] = failure([&] { reviewer.resolve_highlight(workspace, "missing", "h1", "keep"); });
        learning["draftWith"] = failure([&] {
            client.draft_correction(workspace, rejection_id, std::nullopt, std::vector<std::string>{corrected_id});
        });

        const std::string name = env("MIVU_SDK_DESTINATION");
        auto fact_text = [&](const std::string& text) { return text + " (" + name + ")."; };
        const auto added_fact = client.add_fact(workspace, "user", fact_text("Prefers updates by email"));
        const std::string added_id = added_fact.at("id").get<std::string>();
        const auto proposed_fact = client.add_fact(workspace, "workspace", fact_text("Orders ship from Tunis"));
        const std::string proposed_fact_id = proposed_fact.at("id").get<std::string>();
        const auto declined_fact = client.add_fact(workspace, "workspace", fact_text("Orders ship from Sfax"));
        nlohmann::json fact_ids = nlohmann::json::array();
        for (const auto& item : client.memory(workspace, std::string("user"), std::string("operator-a"))) {
            fact_ids.push_back(item.at("id"));
        }
        nlohmann::json memory = nlohmann::json::object();
        memory["added"] = added_fact;
        memory["listed"] = fact_ids;
        memory["edited"] = client.edit_fact(workspace, added_id, fact_text("Prefers updates by email in English"));
        memory["history"] = client.fact(workspace, added_id);
        memory["notProposed"] = failure([&] { client.confirm_fact(workspace, added_id); });
        memory["highlight"] = failure([&] { client.resolve_fact_highlight(workspace, added_id, "h1", "keep"); });
        memory["denied"] = failure([&] { client.add_fact(workspace, "user", "Prefers phone calls.", std::string("reviewer-a")); });
        memory["missing"] = failure([&] { client.fact(workspace, "fact-missing"); });
        memory["proposed"] = proposed_fact;
        memory["confirmed"] = reviewer.confirm_fact(workspace, proposed_fact_id);
        memory["removed"] = reviewer.remove_fact(workspace, proposed_fact_id);
        memory["rejected"] = reviewer.reject_fact(workspace, declined_fact.at("id").get<std::string>());
        memory["fromCorrection"] = client.correction_to_fact(workspace, corrected_id, "user", fact_text("Wants the carrier named"));
        memory["erased"] = client.erase_user_facts(workspace, "operator-a");
        const int threshold = client.draft_threshold(workspace).at("threshold").get<int>();
        nlohmann::json drafting = nlohmann::json::object();
        drafting["threshold"] = threshold;
        drafting["set"] = reviewer.set_draft_threshold(workspace, threshold);
        drafting["refused"] = failure([&] { client.set_draft_threshold(workspace, threshold); });
        drafting["jobs"] = client.drafting_jobs(workspace);
        const std::string hook = "https://hooks.example.com/mivu";
        const auto added = reviewer.add_destination(workspace, name, hook,
                                                    std::vector<std::string>{"notification.approved", "action.waiting", "skill.drafted"});
        const auto exists = failure([&] { reviewer.add_destination(workspace, name, hook); });
        nlohmann::json listed = nlohmann::json::array();
        for (const auto& item : reviewer.destinations(workspace)) listed.push_back(item.at("name"));
        const auto rotated = reviewer.rotate_destination(workspace, name);
        const auto proposed = client.propose_automation(workspace, "What is the status of order ord-100? every 60 minutes",
                                                        std::vector<std::string>{"noteCreate"});
        const std::string proposed_id = proposed.at("id").get<std::string>();
        nlohmann::json automation = nlohmann::json::object();
        automation["proposed"] = proposed;
        automation["routed"] = client.route_automation(workspace, proposed_id, name);
        automation["allowed"] = reviewer.allow_automation(workspace, proposed_id, {"noteCreate"});
        automation["notActive"] = failure([&] { client.run_automation(workspace, proposed_id); });
        automation["activated"] = reviewer.automation(workspace, "activate", proposed_id);
        automation["notPaused"] = failure([&] { reviewer.automation(workspace, "resume", proposed_id); });
        automation["ran"] = client.run_automation(workspace, proposed_id);
        for (const auto& item : client.automation(workspace, "list")) {
            if (item.at("id") == proposed_id) automation["listed"] = item;
        }
        nlohmann::json destinations = {
            {"added", added}, {"exists", exists}, {"listed", listed}, {"rotated", rotated},
            {"removed", reviewer.remove_destination(workspace, name)},
        };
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
            {"learning", learning},
            {"automation", automation},
            {"destinations", destinations},
            {"memory", memory},
            {"drafting", drafting},
        };
        std::cout << report.dump() << std::endl;
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
