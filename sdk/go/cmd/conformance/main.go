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
	rejected := must(client.RejectAction(ctx, workspace, rejectID, ""))
	_, conflictErr := client.ApproveAction(ctx, workspace, rejectID, "")
	actions := map[string]any{
		"pending": pending, "shown": shown, "approved": approved, "rejected": rejected, "conflict": failure(conflictErr),
		"reconciled": must(reviewer.ReconcileAction(ctx, workspace, env("MIVU_SDK_UNCERTAIN_ACTION"), "done", "")),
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
	}
	must(0, json.NewEncoder(os.Stdout).Encode(report))
}
