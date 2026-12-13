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
