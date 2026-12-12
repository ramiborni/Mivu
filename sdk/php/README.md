# Mivu PHP client

Experimental client for the Mivu runtime server (protocol v1). Needs PHP 8.1 or later with the `curl` and `json` extensions. Apache-2.0.

## Install

Add this folder as a Composer path repository and require `mivu/client`, or `require` the two files in `src/` directly.

## Usage

```php
use Mivu\MivuClient;
use Mivu\MivuException;

$client = new MivuClient('https://mivu.example.com', getenv('MIVU_TOKEN'));
$health = $client->health();
$trace = $client->run('demo-a', MivuClient::workflow('getOrderStatus', ['orderId' => 'ord-100']));
echo $trace['status'], ': ', json_encode($trace['result']), "\n";
try { $client->automation('demo-a', 'approve'); }
catch (MivuException $e) { echo "{$e->status} {$e->errorCode}: {$e->getMessage()}\n"; }
```

Responses are decoded as associative arrays, so an empty JSON object comes back as `[]`. Invalid origins, tokens and workspace IDs throw `InvalidArgumentException` before anything is sent. See [../README.md](../README.md) for the protocol and the rules every client follows.
