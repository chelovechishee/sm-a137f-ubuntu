# a13-asr against the whisper.cpp tree (its libwhisper and libparakeet):
#   cmake -S pkg/assistant/asr -B <build> -DWHISPER_SRC=<whisper.cpp clone> [toolchain…]
# pkg/assistant/build.sh does it for the phone.
cmake_minimum_required(VERSION 3.16)
project(a13-asr CXX C)
set(CMAKE_CXX_STANDARD 17)
if(NOT WHISPER_SRC)
  message(FATAL_ERROR "set WHISPER_SRC to the whisper.cpp source tree")
endif()
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(WHISPER_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(WHISPER_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(WHISPER_BUILD_SERVER OFF CACHE BOOL "" FORCE)
set(WHISPER_SDL2 OFF CACHE BOOL "" FORCE)
add_subdirectory(${WHISPER_SRC} whisper EXCLUDE_FROM_ALL)
add_executable(a13-asr a13-asr.cpp)
target_link_libraries(a13-asr PRIVATE whisper parakeet)
