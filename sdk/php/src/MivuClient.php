<?php

declare(strict_types=1);

namespace Mivu;

/**
 * Client for the Mivu v1 runtime API. See sdk/README.md for the protocol.
 * Responses are decoded as associative arrays.
 */
final class MivuClient
{
    private const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
    private const TIMEOUT = 90;

    private string $origin;
    private string $token;

    /** Accepts an HTTPS origin, or an HTTP origin on a loopback address. */
    public function __construct(string $origin, string $token)
    {
        $this->origin = self::parseOrigin($origin);
        if (preg_match('/\A[!-~]+\z/', $token) !== 1) {
            throw new \InvalidArgumentException('Supply a workspace bearer token without whitespace.');
        }
        $this->token = $token;
    }

    private static function parseOrigin(string $origin): string
    {
        $problem = 'Use an HTTPS origin or a loopback HTTP origin.';
        $parts = parse_url($origin);
        if ($parts === false || !isset($parts['scheme'], $parts['host']) || $parts['host'] === '') {
            throw new \InvalidArgumentException($problem);
        }
        $scheme = strtolower($parts['scheme']);
        $host = strtolower($parts['host']);
        $secure = $scheme === 'https';
        $loopback = $scheme === 'http' && in_array($host, self::LOOPBACK, true);
        $path = $parts['path'] ?? '';
        if (!($secure || $loopback) || isset($parts['user']) || isset($parts['pass'])
            || ($path !== '' && $path !== '/') || isset($parts['query']) || isset($parts['fragment'])
            || str_contains($origin, '?') || str_contains($origin, '#') || str_contains($origin, '@')
            || preg_match('/[\s\\\\]/', $origin) === 1) {
            throw new \InvalidArgumentException($problem);
        }
        return $scheme . '://' . $host . (isset($parts['port']) ? ':' . $parts['port'] : '');
    }

    /** Calls one approved tool with string arguments. */
    public static function workflow(string $tool, array $args = []): array
    {
        return ['mode' => 'workflow', 'tool' => $tool, 'args' => (object) $args];
    }

    /** Runs Mivu's agent with the workspace's promoted skills. */
    public static function native(string $question): array
    {
        return ['mode' => 'native', 'question' => $question];
    }

    /** Hands the question to the server's configured external agent. */
    public static function external(string $question): array
    {
        return ['mode' => 'external', 'question' => $question];
    }

    /** Reports whether the server is up. Sends no credential. */
    public function health(): array
    {
        return $this->send('GET', '/v1/health', null, false);
    }

    /** Reports the protocol version and accepted run modes. Sends no credential. */
    public function capabilities(): array
    {
        return $this->send('GET', '/v1/capabilities', null, false);
    }

    /** Starts a run in the workspace and waits for its trace. */
    public function run(string $workspace, array $request): array
    {
        return $this->send('POST', self::workspacePath($workspace, 'runs'), $request, true);
    }

    /** Lists the workspace's run traces. */
    public function runs(string $workspace): array
    {
        return $this->send('GET', self::workspacePath($workspace, 'runs'), null, true);
    }

    /** Performs an automation action. Pass no input for list, jobs and tick. */
    public function automation(string $workspace, string $action, ?string $input = null): mixed
    {
        $path = self::workspacePath($workspace, 'automation');
        $body = ['action' => $action];
        if ($input !== null) {
            $body['input'] = $input;
        }
        return $this->send('POST', $path, $body, true, false);
    }

    /** Lists the workspace's pending actions, optionally only those in one state. */
    public function actions(string $workspace, ?string $state = null): array
    {
        $query = $state === null ? '' : '?state=' . rawurlencode($state);
        return $this->send('GET', self::workspacePath($workspace, 'actions') . $query, null, true);
    }

    /** Shows one pending action. */
    public function action(string $workspace, string $id): array
    {
        return $this->send('GET', self::actionPath($workspace, $id), null, true);
    }

    /** Approves a pending action, which sends its request. */
    public function approveAction(string $workspace, string $id, ?string $note = null): array
    {
        return $this->decide($workspace, $id, 'approve', $note);
    }

    /** Rejects a pending action. */
    public function rejectAction(string $workspace, string $id, ?string $note = null): array
    {
        return $this->decide($workspace, $id, 'reject', $note);
    }

    /** Rules an uncertain action 'done' or 'not_done', optionally after calling a read operation. */
    public function reconcileAction(string $workspace, string $id, string $outcome, ?string $check = null): array
    {
        $body = ['outcome' => $outcome];
        if ($check !== null) {
            $body['check'] = $check;
        }
        return $this->send('POST', self::actionPath($workspace, $id) . '/reconcile', $body, true);
    }

    /**
     * Rejects a pending action with a note, a corrected body and the draft flag, which records a correction.
     * Pass null for no note or no suggested body. With judge (a note and no suggested body) the note becomes the
     * rubric for the write's content.
     */
    public function rejectActionWith(string $workspace, string $id, ?string $note, mixed $suggestedBody = null, bool $draft = false,
                                     bool $judge = false): array
    {
        $body = [];
        if ($note !== null) {
            $body['note'] = $note;
        }
        if ($suggestedBody !== null) {
            $body['suggestedBody'] = $suggestedBody;
        }
        if ($draft) {
            $body['draft'] = true;
        }
        if ($judge) {
            $body['judge'] = true;
        }
        return $this->send('POST', self::actionPath($workspace, $id) . '/reject', $body === [] ? new \stdClass() : $body, true);
    }

    /** Proposes '<question> every <n> minutes' with the writes it may propose, or none when writes is null. */
    public function proposeAutomation(string $workspace, string $input, ?array $writes = null): mixed
    {
        $body = ['action' => 'propose', 'input' => $input];
        if ($writes !== null) {
            $body['writes'] = array_values($writes);
        }
        return $this->send('POST', self::workspacePath($workspace, 'automation'), $body, true, false);
    }

    /** Replaces a schedule's write allowlist; it returns to draft until a reviewer activates it. */
    public function allowAutomation(string $workspace, string $id, array $writes): mixed
    {
        $body = ['action' => 'allow', 'input' => $id, 'writes' => array_values($writes)];
        return $this->send('POST', self::workspacePath($workspace, 'automation'), $body, true, false);
    }

    /** Runs one job of an active schedule now, for its owner or a reviewer; a draft or paused one is refused with automation_not_active. */
    public function runAutomation(string $workspace, string $id): mixed
    {
        $body = ['action' => 'run', 'input' => $id];
        return $this->send('POST', self::workspacePath($workspace, 'automation'), $body, true, false);
    }

    /** Proposes a schedule's destination; null means the local fixture. It applies when a reviewer activates. */
    public function routeAutomation(string $workspace, string $id, ?string $destination): mixed
    {
        $body = ['action' => 'route', 'input' => $id, 'destination' => $destination];
        return $this->send('POST', self::workspacePath($workspace, 'automation'), $body, true, false);
    }

    /** Records 'correct this' on a run. Unless draft is false, the server also drafts a skill; null leaves the default. */
    public function correctRun(string $workspace, string $runId, string $correction, ?bool $draft = null): array
    {
        $body = ['correction' => $correction];
        if ($draft !== null) {
            $body['draft'] = $draft;
        }
        return $this->send('POST', self::subPath($workspace, 'runs', $runId) . '/correct', $body, true);
    }

    /** Lists the workspace's corrections. */
    public function corrections(string $workspace): array
    {
        return $this->send('GET', self::workspacePath($workspace, 'corrections'), null, true);
    }

    /** Shows one correction. */
    public function correction(string $workspace, string $id): array
    {
        return $this->send('GET', self::subPath($workspace, 'corrections', $id), null, true);
    }

    /** Suggests variations of a correction's case. */
    public function suggestCorrection(string $workspace, string $id): array
    {
        return $this->send('POST', self::subPath($workspace, 'corrections', $id) . '/suggest', new \stdClass(), true);
    }

    /** Drafts a skill from a correction, keeping the accepted variation IDs, or none when accept is null. */
    public function draftCorrection(string $workspace, string $id, ?array $accept = null, ?array $with = null): array
    {
        $body = [];
        if ($accept !== null) {
            $body['accept'] = array_values($accept);
        }
        if ($with !== null) {
            $body['with'] = array_values($with);
        }
        return $this->send('POST', self::subPath($workspace, 'corrections', $id) . '/draft', $body === [] ? new \stdClass() : $body, true);
    }

    /** Turns a correction into a fact: scope user (about the run's requester) or workspace (reviewers). */
    public function correctionToFact(string $workspace, string $id, string $scope, string $text): array
    {
        return $this->send('POST', self::subPath($workspace, 'corrections', $id) . '/fact', ['scope' => $scope, 'text' => $text], true);
    }

    /** Lists the facts the caller may see, newest first. Filter keys: scope, user, state (state may be "all"). */
    public function memory(string $workspace, array $filter = []): array
    {
        $query = http_build_query(array_filter($filter, fn ($value) => $value !== null), '', '&', PHP_QUERY_RFC3986);
        return $this->send('GET', self::workspacePath($workspace, 'memory') . ($query === '' ? '' : '?' . $query), null, true);
    }

    /** Adds a fact; it is confirmed at once when the caller may confirm it. */
    public function addFact(string $workspace, string $scope, string $text, ?string $user = null): array
    {
        $body = ['scope' => $scope, 'text' => $text];
        if ($user !== null) {
            $body['user'] = $user;
        }
        return $this->send('POST', self::workspacePath($workspace, 'memory'), $body, true);
    }

    /** One fact with its history. */
    public function fact(string $workspace, string $id): array
    {
        return $this->send('GET', self::subPath($workspace, 'memory', $id), null, true);
    }

    public function confirmFact(string $workspace, string $id): array
    {
        return $this->send('POST', self::subPath($workspace, 'memory', $id) . '/confirm', new \stdClass(), true);
    }

    public function rejectFact(string $workspace, string $id): array
    {
        return $this->send('POST', self::subPath($workspace, 'memory', $id) . '/reject', new \stdClass(), true);
    }

    public function removeFact(string $workspace, string $id): array
    {
        return $this->send('POST', self::subPath($workspace, 'memory', $id) . '/remove', new \stdClass(), true);
    }

    public function editFact(string $workspace, string $id, string $text): array
    {
        return $this->send('POST', self::subPath($workspace, 'memory', $id) . '/edit', ['text' => $text], true);
    }

    public function resolveFactHighlight(string $workspace, string $id, string $highlightId, string $decision): array
    {
        $path = self::subPath($workspace, 'memory', $id) . '/highlights/' . rawurlencode($highlightId);
        return $this->send('POST', $path, ['decision' => $decision], true);
    }

    /** Erases every fact about a user, history included. The user or a reviewer. */
    public function eraseUserFacts(string $workspace, string $userId): array
    {
        return $this->send('DELETE', self::subPath($workspace, 'memory/users', $userId), null, true);
    }

    public function draftThreshold(string $workspace): array
    {
        return $this->send('GET', self::workspacePath($workspace, 'skills/threshold'), null, true);
    }

    /** A whole number from 0 (off) to 20. Reviewers only. */
    public function setDraftThreshold(string $workspace, int $threshold): array
    {
        return $this->send('POST', self::workspacePath($workspace, 'skills/threshold'), ['threshold' => $threshold], true);
    }

    public function draftingJobs(string $workspace): array
    {
        return $this->send('GET', self::workspacePath($workspace, 'drafting-jobs'), null, true);
    }

    /** Lists the drafts made from a correction. */
    public function correctionDrafts(string $workspace, string $id): array
    {
        return $this->send('GET', self::subPath($workspace, 'corrections', $id) . '/drafts', null, true);
    }

    /** Reports each promoted skill's recent corrections and rejections. */
    public function skillHealth(string $workspace): array
    {
        return $this->send('GET', self::workspacePath($workspace, 'skills') . '/health', null, true);
    }

    /** Keeps or removes a highlighted value on a skill proposal. Reviewers only. */
    public function resolveHighlight(string $workspace, string $proposalId, string $highlightId, string $decision): array
    {
        $path = self::subPath($workspace, 'skills', $proposalId) . '/highlights/' . rawurlencode($highlightId);
        return $this->send('POST', $path, ['decision' => $decision], true);
    }

    /** Lists the workspace's webhook destinations. Reviewers only. */
    public function destinations(string $workspace): array
    {
        return $this->send('GET', self::workspacePath($workspace, 'destinations'), null, true);
    }

    /** Adds a webhook destination; the reply carries its signing secret. Pass null events for the default. */
    public function addDestination(string $workspace, string $name, string $url, ?array $events = null, bool $allowPrivate = false): array
    {
        $body = ['name' => $name, 'url' => $url];
        if ($events !== null) {
            $body['events'] = array_values($events);
        }
        if ($allowPrivate) {
            $body['allowPrivate'] = true;
        }
        return $this->send('POST', self::workspacePath($workspace, 'destinations'), $body, true);
    }

    /** Removes a webhook destination. */
    public function removeDestination(string $workspace, string $name): array
    {
        return $this->send('DELETE', self::subPath($workspace, 'destinations', $name), null, true);
    }

    /** Replaces a destination's signing secret; the old one keeps signing for 24 hours. */
    public function rotateDestination(string $workspace, string $name): array
    {
        return $this->send('POST', self::subPath($workspace, 'destinations', $name) . '/rotate', new \stdClass(), true);
    }

    private static function subPath(string $workspace, string $resource, string $id): string
    {
        return self::workspacePath($workspace, $resource) . '/' . rawurlencode($id);
    }

    private function decide(string $workspace, string $id, string $verb, ?string $note): array
    {
        $body = $note === null ? new \stdClass() : ['note' => $note];
        return $this->send('POST', self::actionPath($workspace, $id) . '/' . $verb, $body, true);
    }

    private static function actionPath(string $workspace, string $id): string
    {
        return self::workspacePath($workspace, 'actions') . '/' . rawurlencode($id);
    }

    private static function workspacePath(string $workspace, string $resource): string
    {
        if (preg_match('/\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\z/', $workspace) !== 1) {
            throw new \InvalidArgumentException('Invalid workspace ID.');
        }
        return '/v1/workspaces/' . $workspace . '/' . $resource;
    }

    private function send(string $method, string $path, array|object|null $payload, bool $authenticated, bool $array = true): mixed
    {
        $headers = ['Accept: application/json'];
        if ($authenticated) {
            $headers[] = 'Authorization: Bearer ' . $this->token;
        }
        $handle = curl_init($this->origin . $path);
        $options = [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_TIMEOUT => self::TIMEOUT,
            CURLOPT_CONNECTTIMEOUT => self::TIMEOUT,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
        ];
        if ($payload !== null) {
            $headers[] = 'Content-Type: application/json';
            $options[CURLOPT_POSTFIELDS] = json_encode($payload, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
        }
        $options[CURLOPT_HTTPHEADER] = $headers;
        curl_setopt_array($handle, $options);
        $data = curl_exec($handle);
        if ($data === false) {
            $error = curl_error($handle);
            curl_close($handle);
            throw new \RuntimeException('Could not reach Mivu: ' . $error);
        }
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        curl_close($handle);

        try {
            $body = json_decode((string) $data, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new MivuException($status, 'invalid_response', 'Mivu returned invalid JSON.');
        }
        if ($status < 200 || $status > 299) {
            $code = is_array($body) && is_string($body['error'] ?? null) && $body['error'] !== '' ? $body['error'] : 'request_failed';
            $message = is_array($body) && is_string($body['message'] ?? null) && $body['message'] !== '' ? $body['message'] : 'Mivu request failed.';
            throw new MivuException($status, $code, $message);
        }
        if ($array && !is_array($body)) {
            throw new MivuException($status, 'invalid_response', 'Mivu returned invalid JSON.');
        }
        return $body;
    }
}
