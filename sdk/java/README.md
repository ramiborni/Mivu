# Mivu Java client

Experimental client for the Mivu runtime server (protocol v1). Needs Java 17 or later and no extra packages (`java.net.http` only). Apache-2.0.

## Install

Copy `src/main/java/dev/mivu` into your source tree, or compile it into a jar:

```sh
javac -d build src/main/java/dev/mivu/*.java && jar cf mivu.jar -C build dev
```

## Usage

```java
import dev.mivu.MivuClient;
import dev.mivu.MivuClientException;

var client = new MivuClient("https://mivu.example.com", System.getenv("MIVU_TOKEN"));
var health = client.health();
var trace = client.run("demo-a", MivuClient.workflow("getOrderStatus", Map.of("orderId", "ord-100")));
System.out.println(trace.get("status") + ": " + trace.get("result"));
try { client.automation("demo-a", "approve"); }
catch (MivuClientException e) { System.out.println(e.status() + " " + e.code() + ": " + e.getMessage()); }
```

Responses are parsed JSON (`Map<String, Object>` and `List<Object>`, via the bundled `Json` class). Invalid origins, tokens and workspace IDs throw `IllegalArgumentException` before anything is sent. See [../README.md](../README.md) for the protocol and the rules every client follows.
