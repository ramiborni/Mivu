# Mivu Ruby client

Experimental client for the Mivu runtime server (protocol v1). Needs Ruby 3.1 or later, standard library only. Apache-2.0.

## Install

```sh
gem build mivu.gemspec && gem install mivu-0.1.0.gem
```

## Usage

```ruby
require "mivu"

client = Mivu::Client.new("https://mivu.example.com", ENV.fetch("MIVU_TOKEN"))
health = client.health
trace = client.run("demo-a", Mivu::Client.workflow("getOrderStatus", { "orderId" => "ord-100" }))
puts "#{trace["status"]}: #{trace["result"]}"
begin
  client.automation("demo-a", "approve")
rescue Mivu::Error => e
  puts "#{e.status} #{e.code}: #{e.message}"
end
```

Responses are parsed JSON (`Hash` and `Array`). Invalid origins, tokens and workspace IDs raise `ArgumentError` before anything is sent. See [../README.md](../README.md) for the protocol and the rules every client follows.
