<?php
// Protocol v1 conformance program for the PHP client. See sdk/README.md.

declare(strict_types=1);

require __DIR__ . '/src/MivuException.php';
require __DIR__ . '/src/MivuClient.php';

use Mivu\MivuClient;
use Mivu\MivuException;

function env(string $name): string
{
    $value = getenv($name);
    if ($value === false || $value === '') {
        fwrite(STDERR, "$name is required.\n");
        exit(1);
    }
    return $value;
}

function rejects(callable $action): bool
{
    try {
        $action();
    } catch (MivuException) {
        return false;
    } catch (\InvalidArgumentException) {
        return true;
    }
    return false;
}

function failure(callable $action): array
{
    try {
        $action();
    } catch (MivuException $error) {
        return ['status' => $error->status, 'code' => $error->errorCode];
    }
    throw new \RuntimeException('The request unexpectedly succeeded.');
}

$workspace = env('MIVU_SDK_WORKSPACE');
$client = new MivuClient(env('MIVU_SDK_ORIGIN'), env('MIVU_SDK_TOKEN'));
$args = json_decode(env('MIVU_SDK_ARGS'), true, 512, JSON_THROW_ON_ERROR);

$rejected = [
    'origin' => rejects(fn () => new MivuClient('http://example.com', 'token')),
    'token' => rejects(fn () => new MivuClient(env('MIVU_SDK_ORIGIN'), 'bad token')),
    'workspace' => rejects(fn () => $client->runs('../x')),
];
$denied = failure(fn () => $client->runs(env('MIVU_SDK_OTHER_WORKSPACE')));
$invalid = failure(fn () => $client->automation($workspace, 'approve'));
$workflow = $client->run($workspace, MivuClient::workflow(env('MIVU_SDK_TOOL'), $args));
$reviewer = new MivuClient(env('MIVU_SDK_ORIGIN'), env('MIVU_SDK_REVIEWER_TOKEN'));
$approveId = env('MIVU_SDK_APPROVE_ACTION');
$rejectId = env('MIVU_SDK_REJECT_ACTION');
$actions = [
    'pending' => array_map(fn (array $action) => $action['id'], $client->actions($workspace, 'pending')),
    'shown' => $client->action($workspace, $approveId),
    'approved' => $client->approveAction($workspace, $approveId, 'Approved by the SDK.'),
    'rejected' => $client->rejectAction($workspace, $rejectId),
    'conflict' => failure(fn () => $client->approveAction($workspace, $rejectId)),
    'reconciled' => $reviewer->reconcileAction($workspace, env('MIVU_SDK_UNCERTAIN_ACTION'), 'done'),
];
$native = $client->run($workspace, MivuClient::native(env('MIVU_SDK_QUESTION')));
$runs = array_map(fn (array $run) => $run['id'], $client->runs($workspace));

echo json_encode([
    'health' => $client->health(),
    'capabilities' => $client->capabilities(),
    'rejected' => $rejected,
    'denied' => $denied,
    'invalid' => $invalid,
    'workflow' => $workflow,
    'native' => $native,
    'runs' => $runs,
    'automations' => $client->automation($workspace, 'list'),
    'actions' => $actions,
], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES), "\n";
