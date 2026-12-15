# frozen_string_literal: true

# Client for the Mivu v1 runtime API. See sdk/README.md for the protocol.
require "json"
require "net/http"
require "uri"

module Mivu
  VERSION = "0.1.0"

  # A failure reported by the Mivu server, or a response that was not JSON.
  class Error < StandardError
    attr_reader :status, :code

    def initialize(status, code, message)
      super(message)
      @status = status
      @code = code
    end
  end

  # Talks to one Mivu server with one workspace bearer token. Responses are parsed JSON (Hash/Array).
  class Client
    LOOPBACK = %w[127.0.0.1 localhost [::1] ::1].freeze
    TOKEN = /\A[!-~]+\z/
    WORKSPACE = /\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\z/
    TIMEOUT = 90

    # Calls one approved tool with string arguments.
    def self.workflow(tool, args = {})
      { "mode" => "workflow", "tool" => tool, "args" => args }
    end

    # Runs Mivu's agent with the workspace's promoted skills.
    def self.native(question)
      { "mode" => "native", "question" => question }
    end

    # Hands the question to the server's configured external agent.
    def self.external(question)
      { "mode" => "external", "question" => question }
    end

    # Accepts an HTTPS origin, or an HTTP origin on a loopback address. Raises ArgumentError otherwise.
    def initialize(origin, token)
      @uri = parse_origin(origin)
      raise ArgumentError, "Supply a workspace bearer token without whitespace." unless token.is_a?(String) && TOKEN.match?(token)

      @token = token
    end

    # Reports whether the server is up. Sends no credential.
    def health
      request(Net::HTTP::Get, "/v1/health", nil, false)
    end

    # Reports the protocol version and accepted run modes. Sends no credential.
    def capabilities
      request(Net::HTTP::Get, "/v1/capabilities", nil, false)
    end

    # Starts a run in the workspace and waits for its trace.
    def run(workspace, run_request)
      request(Net::HTTP::Post, workspace_path(workspace, "runs"), run_request, true)
    end

    # Lists the workspace's run traces.
    def runs(workspace)
      request(Net::HTTP::Get, workspace_path(workspace, "runs"), nil, true)
    end

    # Performs an automation action. Pass no input for list, jobs and tick.
    def automation(workspace, action, input = nil)
      path = workspace_path(workspace, "automation")
      body = { "action" => action }
      body["input"] = input unless input.nil?
      request(Net::HTTP::Post, path, body, true)
    end

    # Lists the workspace's pending actions, optionally only those in one state.
    def actions(workspace, state = nil)
      query = state.nil? ? "" : "?state=#{encode(state)}"
      request(Net::HTTP::Get, workspace_path(workspace, "actions") + query, nil, true)
    end

    # Shows one pending action.
    def action(workspace, id)
      request(Net::HTTP::Get, action_path(workspace, id), nil, true)
    end

    # Approves a pending action, which sends its request.
    def approve_action(workspace, id, note = nil)
      decide(workspace, id, "approve", note)
    end

    # Rejects a pending action. A note or suggested_body records a correction; draft: true also drafts a skill from it.
    # judge: true (a note and no suggested_body) makes the note the rubric for the write's content.
    def reject_action(workspace, id, note = nil, suggested_body: nil, draft: false, judge: false)
      body = note.nil? ? {} : { "note" => note }
      body["suggestedBody"] = suggested_body unless suggested_body.nil?
      body["draft"] = true if draft
      body["judge"] = true if judge
      request(Net::HTTP::Post, "#{action_path(workspace, id)}/reject", body, true)
    end

    # Proposes "<question> every <n> minutes" with the writes it may propose.
    def propose_automation(workspace, input, writes = nil)
      body = { "action" => "propose", "input" => input }
      body["writes"] = writes unless writes.nil?
      request(Net::HTTP::Post, workspace_path(workspace, "automation"), body, true)
    end

    # Replaces a schedule's write allowlist; it returns to draft until a reviewer activates it.
    def allow_automation(workspace, id, writes)
      request(Net::HTTP::Post, workspace_path(workspace, "automation"), { "action" => "allow", "input" => id, "writes" => writes }, true)
    end

    # Runs one job of an active schedule now, for its owner or a reviewer; a draft or paused one is refused with automation_not_active.
    def run_automation(workspace, id)
      request(Net::HTTP::Post, workspace_path(workspace, "automation"), { "action" => "run", "input" => id }, true)
    end

    # Proposes a schedule's destination; nil means the local fixture. It applies when a reviewer activates.
    def route_automation(workspace, id, destination)
      request(Net::HTTP::Post, workspace_path(workspace, "automation"),
              { "action" => "route", "input" => id, "destination" => destination }, true)
    end

    # Records "correct this" on a run. Unless draft is false, the server also drafts a skill.
    def correct_run(workspace, run_id, correction, draft = nil)
      body = { "correction" => correction }
      body["draft"] = draft unless draft.nil?
      request(Net::HTTP::Post, "#{sub_path(workspace, "runs", run_id)}/correct", body, true)
    end

    # Lists the workspace's corrections.
    def corrections(workspace)
      request(Net::HTTP::Get, workspace_path(workspace, "corrections"), nil, true)
    end

    # Shows one correction.
    def correction(workspace, id)
      request(Net::HTTP::Get, sub_path(workspace, "corrections", id), nil, true)
    end

    # Suggests variations of a correction's case.
    def suggest_correction(workspace, id)
      request(Net::HTTP::Post, "#{sub_path(workspace, "corrections", id)}/suggest", {}, true)
    end

    # Drafts a skill from a correction, keeping the accepted variation IDs.
    # with: names other corrections on the same skill revision to draft from together.
    def draft_correction(workspace, id, accept = nil, with: nil)
      body = accept.nil? ? {} : { "accept" => accept }
      body["with"] = binding.local_variable_get(:with) unless binding.local_variable_get(:with).nil?
      request(Net::HTTP::Post, "#{sub_path(workspace, "corrections", id)}/draft", body, true)
    end

    # Turns a correction into a fact; returns {"correction", "fact"}. A workspace fact needs a reviewer.
    def correction_to_fact(workspace, id, scope, text)
      request(Net::HTTP::Post, "#{sub_path(workspace, "corrections", id)}/fact", { "scope" => scope, "text" => text }, true)
    end

    # Facts the caller may see, newest first; by default proposed and confirmed ones.
    def memory(workspace, scope: nil, user: nil, state: nil)
      query = { "scope" => scope, "user" => user, "state" => state }.compact.map { |key, value| "#{key}=#{encode(value)}" }.join("&")
      request(Net::HTTP::Get, workspace_path(workspace, "memory") + (query.empty? ? "" : "?#{query}"), nil, true)
    end

    # Adds a fact; a person's fact is confirmed at once when the caller may confirm it.
    def add_fact(workspace, scope, text, user = nil)
      body = { "scope" => scope, "text" => text }
      body["user"] = user unless user.nil?
      request(Net::HTTP::Post, workspace_path(workspace, "memory"), body, true)
    end

    # One fact with its history.
    def fact(workspace, id)
      request(Net::HTTP::Get, sub_path(workspace, "memory", id), nil, true)
    end

    def confirm_fact(workspace, id)
      request(Net::HTTP::Post, "#{sub_path(workspace, "memory", id)}/confirm", {}, true)
    end

    def reject_fact(workspace, id)
      request(Net::HTTP::Post, "#{sub_path(workspace, "memory", id)}/reject", {}, true)
    end

    def remove_fact(workspace, id)
      request(Net::HTTP::Post, "#{sub_path(workspace, "memory", id)}/remove", {}, true)
    end

    def edit_fact(workspace, id, text)
      request(Net::HTTP::Post, "#{sub_path(workspace, "memory", id)}/edit", { "text" => text }, true)
    end

    def resolve_fact_highlight(workspace, id, highlight_id, decision)
      raise ArgumentError, "Supply a highlight ID." unless highlight_id.is_a?(String)

      request(Net::HTTP::Post, "#{sub_path(workspace, "memory", id)}/highlights/#{encode(highlight_id)}", { "decision" => decision }, true)
    end

    # Erases every fact about a user, history included. The user or a reviewer.
    def erase_user_facts(workspace, user_id)
      request(Net::HTTP::Delete, sub_path(workspace, "memory/users", user_id), nil, true)
    end

    def draft_threshold(workspace)
      request(Net::HTTP::Get, "#{workspace_path(workspace, "skills")}/threshold", nil, true)
    end

    # A whole number from 0 (off) to 20. Reviewers only.
    def set_draft_threshold(workspace, threshold)
      request(Net::HTTP::Post, "#{workspace_path(workspace, "skills")}/threshold", { "threshold" => threshold }, true)
    end

    def drafting_jobs(workspace)
      request(Net::HTTP::Get, workspace_path(workspace, "drafting-jobs"), nil, true)
    end

    # Lists the drafts made from a correction.
    def correction_drafts(workspace, id)
      request(Net::HTTP::Get, "#{sub_path(workspace, "corrections", id)}/drafts", nil, true)
    end

    # Reports each promoted skill's recent corrections and rejections.
    def skill_health(workspace)
      request(Net::HTTP::Get, "#{workspace_path(workspace, "skills")}/health", nil, true)
    end

    # Keeps or removes a highlighted value on a skill proposal. Reviewers only.
    def resolve_highlight(workspace, proposal_id, highlight_id, decision)
      raise ArgumentError, "Supply a highlight ID." unless highlight_id.is_a?(String)

      path = "#{sub_path(workspace, "skills", proposal_id)}/highlights/#{encode(highlight_id)}"
      request(Net::HTTP::Post, path, { "decision" => decision }, true)
    end

    # Lists the workspace's webhook destinations. Reviewers only.
    def destinations(workspace)
      request(Net::HTTP::Get, workspace_path(workspace, "destinations"), nil, true)
    end

    # Adds a webhook destination; the reply carries its signing secret.
    def add_destination(workspace, name, url, events: nil, allow_private: false)
      body = { "name" => name, "url" => url }
      body["events"] = events unless events.nil?
      body["allowPrivate"] = true if allow_private
      request(Net::HTTP::Post, workspace_path(workspace, "destinations"), body, true)
    end

    # Removes a webhook destination.
    def remove_destination(workspace, name)
      request(Net::HTTP::Delete, sub_path(workspace, "destinations", name), nil, true)
    end

    # Replaces a destination's signing secret; the old one keeps signing for 24 hours.
    def rotate_destination(workspace, name)
      request(Net::HTTP::Post, "#{sub_path(workspace, "destinations", name)}/rotate", {}, true)
    end

    # Rules an uncertain action "done" or "not_done", optionally after calling a read operation.
    def reconcile_action(workspace, id, outcome, check = nil)
      body = { "outcome" => outcome }
      body["check"] = check unless check.nil?
      request(Net::HTTP::Post, "#{action_path(workspace, id)}/reconcile", body, true)
    end

    private

    def decide(workspace, id, verb, note)
      body = note.nil? ? {} : { "note" => note }
      request(Net::HTTP::Post, "#{action_path(workspace, id)}/#{verb}", body, true)
    end

    def sub_path(workspace, resource, id)
      raise ArgumentError, "Supply an ID." unless id.is_a?(String)

      "#{workspace_path(workspace, resource)}/#{encode(id)}"
    end

    def action_path(workspace, id)
      raise ArgumentError, "Supply a pending action ID." unless id.is_a?(String)

      "#{workspace_path(workspace, "actions")}/#{encode(id)}"
    end

    def encode(value)
      URI.encode_www_form_component(value).gsub("+", "%20")
    end

    def parse_origin(origin)
      problem = "Use an HTTPS origin or a loopback HTTP origin."
      raise ArgumentError, problem unless origin.is_a?(String) && !origin.match?(/[\s?#@\\]/)

      begin
        uri = URI.parse(origin)
      rescue URI::InvalidURIError
        raise ArgumentError, problem
      end
      host = uri.host.to_s.downcase
      secure = uri.scheme == "https"
      loopback = uri.scheme == "http" && LOOPBACK.include?(host)
      if host.empty? || !(secure || loopback) || uri.userinfo || uri.opaque ||
         !["", "/"].include?(uri.path.to_s) || uri.query || uri.fragment
        raise ArgumentError, problem
      end

      URI.parse("#{uri.scheme}://#{uri.host}:#{uri.port}")
    end

    def workspace_path(workspace, resource)
      raise ArgumentError, "Invalid workspace ID." unless workspace.is_a?(String) && WORKSPACE.match?(workspace)

      "/v1/workspaces/#{workspace}/#{resource}"
    end

    def request(klass, path, payload, authenticated)
      req = klass.new(path)
      req["Accept"] = "application/json"
      req["Authorization"] = "Bearer #{@token}" if authenticated
      unless payload.nil?
        req["Content-Type"] = "application/json"
        req.body = JSON.generate(payload)
      end

      http = Net::HTTP.new(@uri.hostname, @uri.port)
      http.use_ssl = @uri.scheme == "https"
      http.open_timeout = TIMEOUT
      http.read_timeout = TIMEOUT
      http.write_timeout = TIMEOUT
      response = http.start { |connection| connection.request(req) }

      status = response.code.to_i
      begin
        body = JSON.parse(response.body.to_s)
      rescue JSON::ParserError
        raise Error.new(status, "invalid_response", "Mivu returned invalid JSON.")
      end
      unless (200..299).cover?(status)
        code = body.is_a?(Hash) && body["error"].is_a?(String) && !body["error"].empty? ? body["error"] : "request_failed"
        message = body.is_a?(Hash) && body["message"].is_a?(String) && !body["message"].empty? ? body["message"] : "Mivu request failed."
        raise Error.new(status, code, message)
      end
      body
    end
  end
end
