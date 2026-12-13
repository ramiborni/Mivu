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

    # Rejects a pending action.
    def reject_action(workspace, id, note = nil)
      decide(workspace, id, "reject", note)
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
