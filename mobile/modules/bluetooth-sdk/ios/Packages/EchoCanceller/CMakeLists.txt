# The phone mic's echo canceller (see README.md), for Android and host tests.
# iOS builds the same files through MentraBluetoothSDK.podspec and Package.swift.
cmake_minimum_required(VERSION 3.18)
project(mentra_echo_canceller C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

file(GLOB_RECURSE MENTRA_AEC_SOURCES CONFIGURE_DEPENDS
  "${CMAKE_CURRENT_SOURCE_DIR}/src/*.cc"
  "${CMAKE_CURRENT_SOURCE_DIR}/third_party/webrtc/*.cc"
  "${CMAKE_CURRENT_SOURCE_DIR}/third_party/webrtc/*.c"
  "${CMAKE_CURRENT_SOURCE_DIR}/third_party/abseil-cpp/*.cc")

add_library(mentra_echo_canceller STATIC ${MENTRA_AEC_SOURCES})
target_include_directories(mentra_echo_canceller
  PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include"
  PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/third_party/webrtc" "${CMAKE_CURRENT_SOURCE_DIR}/third_party/abseil-cpp")

target_compile_definitions(mentra_echo_canceller PRIVATE
  WEBRTC_POSIX WEBRTC_APM_DEBUG_DUMP=0 RTC_DISABLE_LOGGING NDEBUG MENTRA_AEC_GENERIC_X86)
if(ANDROID)
  target_compile_definitions(mentra_echo_canceller PRIVATE WEBRTC_ANDROID WEBRTC_LINUX)
elseif(APPLE)
  target_compile_definitions(mentra_echo_canceller PRIVATE WEBRTC_MAC)
else()
  target_compile_definitions(mentra_echo_canceller PRIVATE WEBRTC_LINUX)
endif()
if(CMAKE_SYSTEM_PROCESSOR MATCHES "^(aarch64|arm64)$" OR ANDROID_ABI STREQUAL "arm64-v8a")
  target_compile_definitions(mentra_echo_canceller PRIVATE WEBRTC_HAS_NEON WEBRTC_ARCH_ARM64)
endif()

# Small: one section per function, so the linker drops what nothing calls, and
# no exceptions or RTTI, as WebRTC builds itself. -Os measured as fast as -O2.
target_compile_options(mentra_echo_canceller PRIVATE
  -Os -ffunction-sections -fdata-sections -fvisibility=hidden -Wno-unused-parameter
  $<$<COMPILE_LANGUAGE:CXX>:-fvisibility-inlines-hidden -fno-exceptions -fno-rtti>)

if(MENTRA_AEC_TESTS)
  enable_testing()
  add_executable(mentra_echo_canceller_test tests/mentra_echo_canceller_test.cc)
  target_link_libraries(mentra_echo_canceller_test mentra_echo_canceller)
  find_package(Threads REQUIRED)
  target_link_libraries(mentra_echo_canceller_test Threads::Threads)
  add_test(NAME mentra_echo_canceller_test
    COMMAND mentra_echo_canceller_test "${CMAKE_CURRENT_SOURCE_DIR}/tests/fixtures")
endif()
