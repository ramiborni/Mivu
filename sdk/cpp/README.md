# Mivu C++ client

Experimental client for the Mivu runtime server (protocol v1). Needs C++17, libcurl and CMake 3.20 or later; CMake fetches nlohmann/json 3.11.3. Apache-2.0.

## Install

```cmake
add_subdirectory(path/to/sdk/cpp mivu)
target_link_libraries(your_app PRIVATE mivu::client)
```

## Usage

```cpp
#include <mivu/client.hpp>

mivu::Client client("https://mivu.example.com", std::getenv("MIVU_TOKEN"));
auto health = client.health();
auto trace = client.run("demo-a", mivu::RunRequest::workflow("getOrderStatus", {{"orderId", "ord-100"}}));
std::cout << trace.status << ": " << trace.result.dump() << "\n";
try { client.automation("demo-a", "approve"); }
catch (const mivu::Error& e) { std::cout << e.status() << " " << e.code() << ": " << e.what() << "\n"; }
```

Invalid origins, tokens and workspace IDs throw `std::invalid_argument` before anything is sent; network failures throw `std::runtime_error`. See [../README.md](../README.md) for the protocol and the rules every client follows. Build the conformance program with `cmake -S . -B build && cmake --build build`.
