// Command conformance checks the Go client against a live Mivu server. See sdk/README.md.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	mivu "github.com/ramiborni/Mivu/sdk/go"
)

func env(name string) string {
	value := os.Getenv(name)
	if value == "" {
		fail(errors.New(name + " is required"))
	}
	return value
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

func must[T any](value T, err error) T {
	if err != nil {
		fail(err)
	}
	return value
}

func failure(err error) map[string]any {
	var mivuErr *mivu.Error
	if !errors.As(err, &mivuErr) {
		fail(fmt.Errorf("expected a Mivu error, got %v", err))
	}
	return map[string]any{"status": mivuErr.Status, "code": mivuErr.Code}
}

func main() {
	ctx := context.Background()
	workspace := env("MIVU_SDK_WORKSPACE")
	client := must(mivu.NewClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_TOKEN")))
	var args map[string]string
	must(0, json.Unmarshal([]byte(env("MIVU_SDK_ARGS")), &args))

	_, originErr := mivu.NewClient("http://example.com", "token")
	_, tokenErr := mivu.NewClient(env("MIVU_SDK_ORIGIN"), "bad token")
	_, workspaceErr := client.Runs(ctx, "../x")
	var asMivu *mivu.Error
	local := func(err error) bool { return err != nil && !errors.As(err, &asMivu) }

	_, deniedErr := client.Runs(ctx, env("MIVU_SDK_OTHER_WORKSPACE"))
	_, invalidErr := client.Automation(ctx, workspace, "approve", "")
	workflow := must(client.Run(ctx, workspace, mivu.Workflow(env("MIVU_SDK_TOOL"), args)))
	reviewer := must(mivu.NewClient(env("MIVU_SDK_ORIGIN"), env("MIVU_SDK_REVIEWER_TOKEN")))
	approveID, rejectID := env("MIVU_SDK_APPROVE_ACTION"), env("MIVU_SDK_REJECT_ACTION")
	pending := []string{}
	for _, action := range must(client.Actions(ctx, workspace, "pending")) {
		pending = append(pending, action.ID)
	}
	shown := must(client.Action(ctx, workspace, approveID))
	approved := must(client.ApproveAction(ctx, workspace, approveID, "Approved by the SDK."))
	rejected := must(client.RejectActionWith(ctx, workspace, rejectID, "Mention the caller.",
		mivu.RejectOptions{SuggestedBody: map[string]string{"text": "Customer called about ord-100."}}))
	_, conflictErr := client.ApproveAction(ctx, workspace, rejectID, "")
	_, judgedErr := client.RejectActionWith(ctx, workspace, rejectID, "", mivu.RejectOptions{Judge: true})
	actions := map[string]any{
		"pending": pending, "shown": shown, "approved": approved, "rejected": rejected, "conflict": failure(conflictErr),
		"judged":     failure(judgedErr),
		"reconciled": must(reviewer.ReconcileAction(ctx, workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done", "")),
	}
	noDraft := false
	var corrected struct {
		ID string `json:"id"`
	}
	correctedRaw := must(client.CorrectRun(ctx, workspace, workflow.ID, "Mention the carrier.", &noDraft))
	must(0, json.Unmarshal(correctedRaw, &corrected))
	correctionIDs := []string{}
	var rejection mivu.Correction
	for _, item := range must(client.Corrections(ctx, workspace)) {
		correctionIDs = append(correctionIDs, item.ID)
		if item.ActionID != nil && *item.ActionID == rejectID {
			rejection = item
		}
	}
	_, suggestErr := client.SuggestCorrection(ctx, workspace, rejection.ID)
	_, draftErr := client.DraftCorrection(ctx, workspace, rejection.ID, nil)
	_, highlightErr := reviewer.ResolveHighlight(ctx, workspace, "missing", "h1", "keep")
	_, draftWithErr := client.DraftCorrectionWith(ctx, workspace, rejection.ID, nil, []string{corrected.ID})
	learning := map[string]any{
		"corrected": correctedRaw, "corrections": correctionIDs,
		"shown": must(client.Correction(ctx, workspace, corrected.ID)), "drafts": must(client.CorrectionDrafts(ctx, workspace, corrected.ID)),
		"rejection": rejection, "suggest": failure(suggestErr), "draft": failure(draftErr),
		"health": must(client.SkillHealth(ctx, workspace)), "highlight": failure(highlightErr),
		"draftWith": failure(draftWithErr),
	}
	name, hook := env("MIVU_SDK_DESTINATION"), "https://hooks.example.com/mivu"
	fact := must(client.AddFact(ctx, workspace, "user", "Prefers updates by email ("+name+").", ""))
	proposedFact := must(client.AddFact(ctx, workspace, "workspace", "Orders ship from Tunis ("+name+").", ""))
	declinedFact := must(client.AddFact(ctx, workspace, "workspace", "Orders ship from Sfax ("+name+").", ""))
	factIDs := []string{}
	for _, item := range must(client.Memory(ctx, workspace, mivu.FactFilter{Scope: "user", User: "operator-a"})) {
		factIDs = append(factIDs, item.ID)
	}
	edited := must(client.EditFact(ctx, workspace, fact.ID, "Prefers updates by email in English ("+name+")."))
	history := must(client.Fact(ctx, workspace, fact.ID))
	_, notProposedErr := client.ConfirmFact(ctx, workspace, fact.ID)
	_, factHighlightErr := client.ResolveFactHighlight(ctx, workspace, fact.ID, "h1", "keep")
	_, factDeniedErr := client.AddFact(ctx, workspace, "user", "Prefers phone calls.", "reviewer-a")
	_, factMissingErr := client.Fact(ctx, workspace, "fact-missing")
	memory := map[string]any{
		"added": fact, "listed": factIDs, "edited": edited, "history": history,
		"notProposed": failure(notProposedErr), "highlight": failure(factHighlightErr),
		"denied": failure(factDeniedErr), "missing": failure(factMissingErr), "proposed": proposedFact,
		"confirmed":      must(reviewer.ConfirmFact(ctx, workspace, proposedFact.ID)),
		"removed":        must(reviewer.RemoveFact(ctx, workspace, proposedFact.ID)),
		"rejected":       must(reviewer.RejectFact(ctx, workspace, declinedFact.ID)),
		"fromCorrection": must(client.CorrectionToFact(ctx, workspace, corrected.ID, "user", "Wants the carrier named ("+name+").")),
	}
	memory["erased"] = must(client.EraseUserFacts(ctx, workspace, "operator-a"))
	threshold := must(client.DraftThreshold(ctx, workspace)).Threshold
	set := must(reviewer.SetDraftThreshold(ctx, workspace, threshold))
	_, refusedErr := client.SetDraftThreshold(ctx, workspace, threshold)
	drafting := map[string]any{
		"threshold": threshold, "set": set, "refused": failure(refusedErr), "jobs": must(client.DraftingJobs(ctx, workspace)),
	}
	added := must(reviewer.AddDestination(ctx, workspace, name, hook,
		[]string{mivu.EventNotificationApproved, mivu.EventActionWaiting, mivu.EventSkillDrafted}, false))
	_, existsErr := reviewer.AddDestination(ctx, workspace, name, hook, nil, false)
	listed := []string{}
	for _, item := range must(reviewer.Destinations(ctx, workspace)) {
		listed = append(listed, item.Name)
	}
	rotated := must(reviewer.RotateDestination(ctx, workspace, name))
	proposedRaw := must(client.ProposeAutomation(ctx, workspace, "What is the status of order ord-100? every 60 minutes", []string{"noteCreate"}))
	var proposed struct {
		ID string `json:"id"`
	}
	must(0, json.Unmarshal(proposedRaw, &proposed))
	routed := must(client.RouteAutomation(ctx, workspace, proposed.ID, &name))
	allowed := must(reviewer.AllowAutomation(ctx, workspace, proposed.ID, []string{"noteCreate"}))
	_, notActiveErr := client.RunAutomation(ctx, workspace, proposed.ID)
	activated := must(reviewer.Automation(ctx, workspace, "activate", proposed.ID))
	_, resumeErr := reviewer.Automation(ctx, workspace, "resume", proposed.ID)
	ran := must(client.RunAutomation(ctx, workspace, proposed.ID))
	var schedules []map[string]any
	must(0, json.Unmarshal(must(client.Automation(ctx, workspace, "list", "")), &schedules))
	var listedSchedule map[string]any
	for _, item := range schedules {
		if item["id"] == proposed.ID {
			listedSchedule = item
		}
	}
	automation := map[string]any{
		"proposed": proposedRaw, "routed": routed, "allowed": allowed, "activated": activated,
		"notPaused": failure(resumeErr), "notActive": failure(notActiveErr), "ran": ran, "listed": listedSchedule,
	}
	destinations := map[string]any{
		"added": added, "exists": failure(existsErr), "listed": listed, "rotated": rotated,
		"removed": must(reviewer.RemoveDestination(ctx, workspace, name)),
	}
	native := must(client.Run(ctx, workspace, mivu.Native(env("MIVU_SDK_QUESTION"))))
	ids := []string{}
	for _, run := range must(client.Runs(ctx, workspace)) {
		ids = append(ids, run.ID)
	}
	report := map[string]any{
		"health":       must(client.Health(ctx)),
		"capabilities": must(client.Capabilities(ctx)),
		"rejected":     map[string]bool{"origin": local(originErr), "token": local(tokenErr), "workspace": local(workspaceErr)},
		"denied":       failure(deniedErr),
		"invalid":      failure(invalidErr),
		"workflow":     workflow,
		"native":       native,
		"runs":         ids,
		"automations":  must(client.Automation(ctx, workspace, "list", "")),
		"actions":      actions,
		"learning":     learning,
		"automation":   automation,
		"destinations": destinations,
		"memory":       memory,
		"drafting":     drafting,
	}
	must(0, json.NewEncoder(os.Stdout).Encode(report))
}
