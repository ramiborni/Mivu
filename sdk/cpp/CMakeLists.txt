cmake_minimum_required(VERSION 3.20)
project(mivu VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(CURL REQUIRED)

include(FetchContent)
FetchContent_Declare(
  nlohmann_json
  URL https://github.com/nlohmann/json/releases/download/v3.11.3/json.tar.xz
  URL_HASH SHA256=d6c65aca6b1ed68e7a182f4757257b107ae403032760ed6ef121c9d55e81757d
  DOWNLOAD_EXTRACT_TIMESTAMP TRUE
)
FetchContent_MakeAvailable(nlohmann_json)

add_library(mivu src/client.cpp)
add_library(mivu::client ALIAS mivu)
target_include_directories(mivu PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_link_libraries(mivu PUBLIC nlohmann_json::nlohmann_json PRIVATE CURL::libcurl)

add_executable(mivu_conformance conformance/main.cpp)
target_link_libraries(mivu_conformance PRIVATE mivu)
