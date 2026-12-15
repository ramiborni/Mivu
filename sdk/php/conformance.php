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
    'rejected' => $client->rejectActionWith($workspace, $rejectId, 'Mention the caller.', ['text' => 'Customer called about ord-100.']),
    'conflict' => failure(fn () => $client->approveAction($workspace, $rejectId)),
    'judged' => failure(fn () => $client->rejectActionWith($workspace, $rejectId, null, judge: true)),
    'reconciled' => $reviewer->reconcileAction($workspace, env('MIVU_SDK_UNCERTAIN_ACTION'), 'done'),
];
$corrected = $client->correctRun($workspace, $workflow['id'], 'Mention the carrier.', false);
$all = $client->corrections($workspace);
$rejection = array_values(array_filter($all, fn (array $item) => ($item['actionId'] ?? null) === $rejectId))[0];
$learning = [
    'corrected' => $corrected,
    'corrections' => array_map(fn (array $item) => $item['id'], $all),
    'shown' => $client->correction($workspace, $corrected['id']),
    'drafts' => $client->correctionDrafts($workspace, $corrected['id']),
    'rejection' => $rejection,
    'suggest' => failure(fn () => $client->suggestCorrection($workspace, $rejection['id'])),
    'draft' => failure(fn () => $client->draftCorrection($workspace, $rejection['id'])),
    'health' => $client->skillHealth($workspace),
    'highlight' => failure(fn () => $reviewer->resolveHighlight($workspace, 'missing', 'h1', 'keep')),
    'draftWith' => failure(fn () => $client->draftCorrection($workspace, $rejection['id'], null, [$corrected['id']])),
];
$name = env('MIVU_SDK_DESTINATION');
$hook = 'https://hooks.example.com/mivu';
$fact = $client->addFact($workspace, 'user', "Prefers updates by email ($name).");
$proposedFact = $client->addFact($workspace, 'workspace', "Orders ship from Tunis ($name).");
$declinedFact = $client->addFact($workspace, 'workspace', "Orders ship from Sfax ($name).");
$memory = [
    'added' => $fact,
    'listed' => array_map(fn (array $item) => $item['id'], $client->memory($workspace, ['scope' => 'user', 'user' => 'operator-a'])),
    'edited' => $client->editFact($workspace, $fact['id'], "Prefers updates by email in English ($name)."),
    'history' => $client->fact($workspace, $fact['id']),
    'notProposed' => failure(fn () => $client->confirmFact($workspace, $fact['id'])),
    'highlight' => failure(fn () => $client->resolveFactHighlight($workspace, $fact['id'], 'h1', 'keep')),
    'denied' => failure(fn () => $client->addFact($workspace, 'user', 'Prefers phone calls.', 'reviewer-a')),
    'missing' => failure(fn () => $client->fact($workspace, 'fact-missing')),
    'proposed' => $proposedFact,
    'confirmed' => $reviewer->confirmFact($workspace, $proposedFact['id']),
    'removed' => $reviewer->removeFact($workspace, $proposedFact['id']),
    'rejected' => $reviewer->rejectFact($workspace, $declinedFact['id']),
    'fromCorrection' => $client->correctionToFact($workspace, $corrected['id'], 'user', "Wants the carrier named ($name)."),
];
$memory['erased'] = $client->eraseUserFacts($workspace, 'operator-a');
$threshold = $client->draftThreshold($workspace)['threshold'];
$drafting = [
    'threshold' => $threshold,
    'set' => $reviewer->setDraftThreshold($workspace, $threshold),
    'refused' => failure(fn () => $client->setDraftThreshold($workspace, $threshold)),
    'jobs' => $client->draftingJobs($workspace),
];
$added = $reviewer->addDestination($workspace, $name, $hook, ['notification.approved', 'action.waiting', 'skill.drafted']);
$exists = failure(fn () => $reviewer->addDestination($workspace, $name, $hook));
$listed = array_map(fn (array $item) => $item['name'], $reviewer->destinations($workspace));
$rotated = $reviewer->rotateDestination($workspace, $name);
$proposed = $client->proposeAutomation($workspace, 'What is the status of order ord-100? every 60 minutes', ['noteCreate']);
$automation = [
    'proposed' => $proposed,
    'routed' => $client->routeAutomation($workspace, $proposed['id'], $name),
    'allowed' => $reviewer->allowAutomation($workspace, $proposed['id'], ['noteCreate']),
    'notActive' => failure(fn () => $client->runAutomation($workspace, $proposed['id'])),
    'activated' => $reviewer->automation($workspace, 'activate', $proposed['id']),
    'notPaused' => failure(fn () => $reviewer->automation($workspace, 'resume', $proposed['id'])),
    'ran' => $client->runAutomation($workspace, $proposed['id']),
    'listed' => array_values(array_filter($client->automation($workspace, 'list'), fn (array $item) => $item['id'] === $proposed['id']))[0],
];
$destinations = [
    'added' => $added, 'exists' => $exists, 'listed' => $listed, 'rotated' => $rotated,
    'removed' => $reviewer->removeDestination($workspace, $name),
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
    'learning' => $learning,
    'automation' => $automation,
    'destinations' => $destinations,
    'memory' => $memory,
    'drafting' => $drafting,
], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES), "\n";
