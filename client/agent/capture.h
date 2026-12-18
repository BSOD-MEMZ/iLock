#pragma once
#include <condition_variable>
#include <functional>
#include <mutex>
#include <thread>
#include <nlohmann/json.hpp>

// Captures the primary display with GDI and JPEG-encodes it with GDI+. Runs on
// its own thread and only produces frames while a server stream is active.
class ScreenStreamer {
 public:
  using SendCallback = std::function<bool(const nlohmann::json&)>;

  explicit ScreenStreamer(SendCallback send);
  ~ScreenStreamer();
  ScreenStreamer(const ScreenStreamer&) = delete;
  ScreenStreamer& operator=(const ScreenStreamer&) = delete;

  // Handles a server "screen:start" message ({intervalMs,width,quality}).
  void StartFromMessage(const nlohmann::json& message);
  void Stop();
  // Stops the capture loop and joins the thread. Safe to call repeatedly.
  void Shutdown();

 private:
  void ThreadMain();
  bool CaptureFrame(int requestedWidth, int quality, nlohmann::json& frame);

  SendCallback send_;
  std::thread thread_;
  std::mutex mutex_;
  std::condition_variable cv_;
  bool running_ = false;
  bool stopping_ = false;
  bool restart_ = false;
  int intervalMs_ = 1500;
  int width_ = 480;
  int quality_ = 42;
};
