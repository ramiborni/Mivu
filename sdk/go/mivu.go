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
