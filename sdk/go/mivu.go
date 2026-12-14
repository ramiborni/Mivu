// Package mivu is a client for the Mivu v1 runtime API. See sdk/README.md for the protocol.
package mivu

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"time"
)

// Error is a failure reported by the Mivu server, or a response that was not JSON.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return fmt.Sprintf("mivu: %s (%d): %s", e.Code, e.Status, e.Message) }

// RunRequest is one of Workflow, Native or External.
type RunRequest struct {
	Mode     string            `json:"mode"`
	Tool     string            `json:"tool,omitempty"`
	Args     map[string]string `json:"args,omitempty"`
	Question string            `json:"question,omitempty"`
}

// Workflow calls one approved tool with string arguments.
func Workflow(tool string, args map[string]string) RunRequest {
	if args == nil {
		args = map[string]string{}
	}
	return RunRequest{Mode: "workflow", Tool: tool, Args: args}
}

// Native runs Mivu's agent with the workspace's promoted skills.
func Native(question string) RunRequest { return RunRequest{Mode: "native", Question: question} }

// External hands the question to the server's configured external agent.
func External(question string) RunRequest { return RunRequest{Mode: "external", Question: question} }

// RunStep is one tool call made during a native run.
type RunStep struct {
	Tool       string          `json:"tool"`
	Args       map[string]any  `json:"args"`
	Status     string          `json:"status"`
	Result     json.RawMessage `json:"result,omitempty"`
	Error      string          `json:"error,omitempty"`
	HTTPStatus int             `json:"httpStatus,omitempty"`
}

// RunTrace is the server's record of one run.
type RunTrace struct {
	ID         string            `json:"id"`
	Workspace  string            `json:"workspace"`
	Actor      string            `json:"actor"`
	Mode       string            `json:"mode,omitempty"`
	Status     string            `json:"status"`
	Tool       string            `json:"tool,omitempty"`
	Args       map[string]string `json:"args,omitempty"`
	Result     json.RawMessage   `json:"result,omitempty"`
	Question   string            `json:"question,omitempty"`
	Answer     string            `json:"answer,omitempty"`
	Steps      []RunStep         `json:"steps,omitempty"`
	Error      string            `json:"error,omitempty"`
	HTTPStatus int               `json:"httpStatus,omitempty"`
}

// Health is the unauthenticated liveness response.
type Health struct {
	Status  string `json:"status"`
	Version int    `json:"version"`
}

// Capabilities lists the run modes the server accepts.
type Capabilities struct {
	Version    int      `json:"version"`
	Modes      []string `json:"modes"`
	Automation bool     `json:"automation"`
	Actions    bool     `json:"actions"`
	// 0.3 resources.
	Corrections      bool `json:"corrections"`
	SkillDrafting    bool `json:"skillDrafting"`
	SkillHighlights  bool `json:"skillHighlights"`
	AutomationWrites bool `json:"automationWrites"`
	AutomationLimits bool `json:"automationLimits"`
	Destinations     bool `json:"destinations"`
	AutomationRunNow bool `json:"automationRunNow"`
}

// Correction is a correction recorded from "correct this" on a run, or from a rejection with a reason or corrected body.
type Correction struct {
	ID             string          `json:"id"`
	Workspace      string          `json:"workspace"`
	Source         string          `json:"source"`
	RunID          string          `json:"runId"`
	ActionID       *string         `json:"actionId"`
	Operation      *string         `json:"operation"`
	Correction     *string         `json:"correction"`
	SuggestedBody  json.RawMessage `json:"suggestedBody"`
	Author         string          `json:"author"`
	CreatedAt      string          `json:"createdAt"`
	DraftRequested bool            `json:"draftRequested"`
	Question       *string         `json:"question"`
	Skill          json.RawMessage `json:"skill"`
	Skills         json.RawMessage `json:"skills"`
}

// Destination is a webhook destination. Secret is set only in the replies to add and rotate.
type Destination struct {
	Name         string   `json:"name"`
	URL          string   `json:"url"`
	Events       []string `json:"events"`
	AllowPrivate bool     `json:"allowPrivate"`
	CreatedBy    string   `json:"createdBy"`
	CreatedAt    string   `json:"createdAt"`
	Secret       string   `json:"secret,omitempty"`
}

// RejectOptions adds a corrected body, the draft flag and the judge flag to a rejection.
type RejectOptions struct {
	SuggestedBody any  // nil sends none
	Draft         bool // drafts a skill from the correction at once
	Judge         bool // the note becomes the rubric for the write's content; needs a note and no suggested body
}

// PendingAction is a write the agent proposed, with its decision, receipt and reconciliation once they exist.
type PendingAction struct {
	ID             string          `json:"id"`
	Workspace      string          `json:"workspace"`
	RunID          string          `json:"runId"`
	Operation      string          `json:"operation"`
	Method         string          `json:"method"`
	Path           string          `json:"path"`
	Body           json.RawMessage `json:"body"`
	Risk           string          `json:"risk"`
	RequestedBy    string          `json:"requestedBy"`
	State          string          `json:"state"`
	CreatedAt      string          `json:"createdAt"`
	ExpiresAt      string          `json:"expiresAt"`
	DecidedBy      *string         `json:"decidedBy"`
	Note           *string         `json:"note"`
	Receipt        json.RawMessage `json:"receipt"`
	Reconciliation json.RawMessage `json:"reconciliation"`
	// DuplicateOf lists earlier actions with the same request that were pending, or done in the last 24 hours.
	DuplicateOf []string `json:"duplicateOf"`
}

// Client talks to one Mivu server with one workspace bearer token.
type Client struct {
	origin string
	token  string
	http   *http.Client
}

var (
	tokenPattern     = regexp.MustCompile(`^[!-~]+$`)
	workspacePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	loopbackHosts    = map[string]bool{"127.0.0.1": true, "localhost": true, "::1": true}
)

// NewClient accepts an HTTPS origin, or an HTTP origin on a loopback address.
func NewClient(origin, token string) (*Client, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Path != "" && u.Path != "/") ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Opaque != "" ||
		!(u.Scheme == "https" || (u.Scheme == "http" && loopbackHosts[u.Hostname()])) {
		return nil, errors.New("mivu: use an HTTPS origin or a loopback HTTP origin")
	}
	if !tokenPattern.MatchString(token) {
		return nil, errors.New("mivu: supply a workspace bearer token without whitespace")
	}
	return &Client{
		origin: u.Scheme + "://" + u.Host,
		token:  token,
		http: &http.Client{
			Timeout:       90 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

// Health reports whether the server is up. It sends no credential.
func (c *Client) Health(ctx context.Context) (Health, error) {
	var out Health
	return out, c.do(ctx, http.MethodGet, "/v1/health", nil, false, &out)
}

// Capabilities reports the protocol version and accepted run modes. It sends no credential.
func (c *Client) Capabilities(ctx context.Context) (Capabilities, error) {
	var out Capabilities
	return out, c.do(ctx, http.MethodGet, "/v1/capabilities", nil, false, &out)
}

// Run starts a run in the workspace and waits for its trace.
func (c *Client) Run(ctx context.Context, workspace string, request RunRequest) (RunTrace, error) {
	var out RunTrace
	path, err := workspacePath(workspace, "runs")
	if err != nil {
		return out, err
	}
	return out, c.do(ctx, http.MethodPost, path, request, true, &out)
}

// Runs lists the workspace's run traces.
func (c *Client) Runs(ctx context.Context, workspace string) ([]RunTrace, error) {
	var out []RunTrace
	path, err := workspacePath(workspace, "runs")
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// Automation performs an automation action. Pass an empty input for list, jobs and tick.
func (c *Client) Automation(ctx context.Context, workspace, action, input string) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := workspacePath(workspace, "automation")
	if err != nil {
		return nil, err
	}
	body := map[string]string{"action": action}
	if input != "" {
		body["input"] = input
	}
	return out, c.do(ctx, http.MethodPost, path, body, true, &out)
}

// Actions lists the workspace's pending actions. Pass an empty state for all of them.
func (c *Client) Actions(ctx context.Context, workspace, state string) ([]PendingAction, error) {
	var out []PendingAction
	path, err := workspacePath(workspace, "actions")
	if err != nil {
		return nil, err
	}
	if state != "" {
		path += "?state=" + url.QueryEscape(state)
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// Action shows one pending action.
func (c *Client) Action(ctx context.Context, workspace, id string) (PendingAction, error) {
	var out PendingAction
	path, err := actionPath(workspace, id)
	if err != nil {
		return out, err
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// ApproveAction approves a pending action, which sends its request. Pass an empty note for none.
func (c *Client) ApproveAction(ctx context.Context, workspace, id, note string) (PendingAction, error) {
	return c.decide(ctx, workspace, id, "approve", note)
}

// RejectAction rejects a pending action. Pass an empty note for none.
func (c *Client) RejectAction(ctx context.Context, workspace, id, note string) (PendingAction, error) {
	return c.decide(ctx, workspace, id, "reject", note)
}

// ReconcileAction rules an uncertain action "done" or "not_done". Pass an empty check to skip the read check.
func (c *Client) ReconcileAction(ctx context.Context, workspace, id, outcome, check string) (PendingAction, error) {
	var out PendingAction
	path, err := actionPath(workspace, id)
	if err != nil {
		return out, err
	}
	body := map[string]string{"outcome": outcome}
	if check != "" {
		body["check"] = check
	}
	return out, c.do(ctx, http.MethodPost, path+"/reconcile", body, true, &out)
}

func (c *Client) decide(ctx context.Context, workspace, id, verb, note string) (PendingAction, error) {
	var out PendingAction
	path, err := actionPath(workspace, id)
	if err != nil {
		return out, err
	}
	body := map[string]string{}
	if note != "" {
		body["note"] = note
	}
	return out, c.do(ctx, http.MethodPost, path+"/"+verb, body, true, &out)
}

// RejectActionWith rejects a pending action with a note, a suggested body and the draft flag, which records a correction.
func (c *Client) RejectActionWith(ctx context.Context, workspace, id, note string, options RejectOptions) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := actionPath(workspace, id)
	if err != nil {
		return nil, err
	}
	body := map[string]any{}
	if note != "" {
		body["note"] = note
	}
	if options.SuggestedBody != nil {
		body["suggestedBody"] = options.SuggestedBody
	}
	if options.Draft {
		body["draft"] = true
	}
	if options.Judge {
		body["judge"] = true
	}
	return out, c.do(ctx, http.MethodPost, path+"/reject", body, true, &out)
}

func (c *Client) automationWith(ctx context.Context, workspace string, body map[string]any) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := workspacePath(workspace, "automation")
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodPost, path, body, true, &out)
}

// ProposeAutomation proposes "<question> every <n> minutes" with the writes it may propose. Pass nil writes for none.
func (c *Client) ProposeAutomation(ctx context.Context, workspace, input string, writes []string) (json.RawMessage, error) {
	body := map[string]any{"action": "propose", "input": input}
	if writes != nil {
		body["writes"] = writes
	}
	return c.automationWith(ctx, workspace, body)
}

// AllowAutomation replaces a schedule's write allowlist; the schedule returns to draft until a reviewer activates it.
func (c *Client) AllowAutomation(ctx context.Context, workspace, id string, writes []string) (json.RawMessage, error) {
	if writes == nil {
		writes = []string{}
	}
	return c.automationWith(ctx, workspace, map[string]any{"action": "allow", "input": id, "writes": writes})
}

// RouteAutomation proposes a schedule's destination; nil means the local fixture. It applies when a reviewer activates.
func (c *Client) RouteAutomation(ctx context.Context, workspace, id string, destination *string) (json.RawMessage, error) {
	return c.automationWith(ctx, workspace, map[string]any{"action": "route", "input": id, "destination": destination})
}

// RunAutomation runs one job of an active schedule now, for its owner or a reviewer.
// A draft or paused schedule is refused with automation_not_active.
func (c *Client) RunAutomation(ctx context.Context, workspace, id string) (json.RawMessage, error) {
	return c.automationWith(ctx, workspace, map[string]any{"action": "run", "input": id})
}

// CorrectRun records "correct this" on a run. Without draft=false the server also drafts a skill and adds the draft to the reply.
func (c *Client) CorrectRun(ctx context.Context, workspace, runID, correction string, draft *bool) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := workspacePath(workspace, "runs")
	if err != nil {
		return nil, err
	}
	body := map[string]any{"correction": correction}
	if draft != nil {
		body["draft"] = *draft
	}
	return out, c.do(ctx, http.MethodPost, path+"/"+url.PathEscape(runID)+"/correct", body, true, &out)
}

// Corrections lists the workspace's corrections.
func (c *Client) Corrections(ctx context.Context, workspace string) ([]Correction, error) {
	var out []Correction
	path, err := workspacePath(workspace, "corrections")
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// Correction shows one correction.
func (c *Client) Correction(ctx context.Context, workspace, id string) (Correction, error) {
	var out Correction
	path, err := subPath(workspace, "corrections", id)
	if err != nil {
		return out, err
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// SuggestCorrection asks for variations of a correction's case.
func (c *Client) SuggestCorrection(ctx context.Context, workspace, id string) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := subPath(workspace, "corrections", id)
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodPost, path+"/suggest", map[string]any{}, true, &out)
}

// DraftCorrection drafts a skill from a correction, keeping the accepted variation IDs. Pass nil to accept none.
func (c *Client) DraftCorrection(ctx context.Context, workspace, id string, accept []string) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := subPath(workspace, "corrections", id)
	if err != nil {
		return nil, err
	}
	body := map[string]any{}
	if accept != nil {
		body["accept"] = accept
	}
	return out, c.do(ctx, http.MethodPost, path+"/draft", body, true, &out)
}

// CorrectionDrafts lists the drafts made from a correction.
func (c *Client) CorrectionDrafts(ctx context.Context, workspace, id string) ([]json.RawMessage, error) {
	var out []json.RawMessage
	path, err := subPath(workspace, "corrections", id)
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodGet, path+"/drafts", nil, true, &out)
}

// SkillHealth reports each promoted skill's recent corrections and rejections.
func (c *Client) SkillHealth(ctx context.Context, workspace string) ([]json.RawMessage, error) {
	var out []json.RawMessage
	path, err := workspacePath(workspace, "skills/health")
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// ResolveHighlight keeps or removes a highlighted value on a skill proposal. Reviewers only.
func (c *Client) ResolveHighlight(ctx context.Context, workspace, proposalID, highlightID, decision string) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := subPath(workspace, "skills", proposalID)
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodPost, path+"/highlights/"+url.PathEscape(highlightID), map[string]string{"decision": decision}, true, &out)
}

// Destinations lists the workspace's webhook destinations. Reviewers only.
func (c *Client) Destinations(ctx context.Context, workspace string) ([]Destination, error) {
	var out []Destination
	path, err := workspacePath(workspace, "destinations")
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodGet, path, nil, true, &out)
}

// AddDestination adds a webhook destination; the reply carries its signing secret. Pass nil events for the default.
func (c *Client) AddDestination(ctx context.Context, workspace, name, destinationURL string, events []string, allowPrivate bool) (Destination, error) {
	var out Destination
	path, err := workspacePath(workspace, "destinations")
	if err != nil {
		return out, err
	}
	body := map[string]any{"name": name, "url": destinationURL}
	if events != nil {
		body["events"] = events
	}
	if allowPrivate {
		body["allowPrivate"] = true
	}
	return out, c.do(ctx, http.MethodPost, path, body, true, &out)
}

// RemoveDestination removes a webhook destination.
func (c *Client) RemoveDestination(ctx context.Context, workspace, name string) (json.RawMessage, error) {
	var out json.RawMessage
	path, err := subPath(workspace, "destinations", name)
	if err != nil {
		return nil, err
	}
	return out, c.do(ctx, http.MethodDelete, path, nil, true, &out)
}

// RotateDestination replaces a destination's signing secret; the old one keeps signing for 24 hours.
func (c *Client) RotateDestination(ctx context.Context, workspace, name string) (Destination, error) {
	var out Destination
	path, err := subPath(workspace, "destinations", name)
	if err != nil {
		return out, err
	}
	return out, c.do(ctx, http.MethodPost, path+"/rotate", map[string]any{}, true, &out)
}

func subPath(workspace, resource, id string) (string, error) {
	path, err := workspacePath(workspace, resource)
	if err != nil {
		return "", err
	}
	return path + "/" + url.PathEscape(id), nil
}

func actionPath(workspace, id string) (string, error) {
	path, err := workspacePath(workspace, "actions")
	if err != nil {
		return "", err
	}
	return path + "/" + url.PathEscape(id), nil
}

func workspacePath(workspace, resource string) (string, error) {
	if !workspacePattern.MatchString(workspace) {
		return "", errors.New("mivu: invalid workspace ID")
	}
	return "/v1/workspaces/" + workspace + "/" + resource, nil
}

func (c *Client) do(ctx context.Context, method, path string, payload any, authenticated bool, out any) error {
	var body io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(encoded)
	}
	request, err := http.NewRequestWithContext(ctx, method, c.origin+path, body)
	if err != nil {
		return err
	}
	request.Header.Set("Accept", "application/json")
	if payload != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if authenticated {
		request.Header.Set("Authorization", "Bearer "+c.token)
	}
	response, err := c.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 32<<20))
	if err != nil {
		return err
	}
	if response.StatusCode < 200 || response.StatusCode > 299 {
		var failure struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal(data, &failure) != nil {
			return &Error{response.StatusCode, "invalid_response", "Mivu returned invalid JSON."}
		}
		if failure.Error == "" {
			failure.Error = "request_failed"
		}
		if failure.Message == "" {
			failure.Message = "Mivu request failed."
		}
		return &Error{response.StatusCode, failure.Error, failure.Message}
	}
	if err := json.Unmarshal(data, out); err != nil {
		return &Error{response.StatusCode, "invalid_response", "Mivu returned invalid JSON."}
	}
	return nil
}
