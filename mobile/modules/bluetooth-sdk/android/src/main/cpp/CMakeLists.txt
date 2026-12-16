# The Bluetooth SDK's own native code: the phone mic's echo canceller
# (ios/Packages/EchoCanceller, shared with iOS) and its JNI glue.
cmake_minimum_required(VERSION 3.18.1)
project(mentra_bluetooth_sdk_native C CXX)

add_subdirectory(
  "${CMAKE_CURRENT_SOURCE_DIR}/../../../../ios/Packages/EchoCanceller"
  "${CMAKE_CURRENT_BINARY_DIR}/echo_canceller")

add_library(mentra_echo_canceller_jni SHARED echo_canceller_jni.cc)
target_link_libraries(mentra_echo_canceller_jni PRIVATE mentra_echo_canceller log)
target_compile_options(mentra_echo_canceller_jni PRIVATE -Os -fvisibility=hidden -fno-exceptions -fno-rtti)
# Keep only what the JNI functions reach, fold identical code, and export nothing else.
target_link_options(mentra_echo_canceller_jni PRIVATE
  -Wl,--gc-sections -Wl,--icf=all -Wl,--exclude-libs,ALL)
