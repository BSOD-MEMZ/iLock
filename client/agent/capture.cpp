#include "capture.h"

#include "log.h"
#include "util.h"

#include <windows.h>
#include <objbase.h>
#include <gdiplus.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <vector>

namespace {

constexpr int kMaxWidth = 640;
constexpr int kMaxHeight = 500;

bool GetJpegEncoderClsid(CLSID& clsid) {
  UINT num = 0, size = 0;
  if (Gdiplus::GetImageEncodersSize(&num, &size) != Gdiplus::Ok || size == 0) return false;
  std::vector<BYTE> buffer(size);
  auto* encoders = reinterpret_cast<Gdiplus::ImageCodecInfo*>(buffer.data());
  if (Gdiplus::GetImageEncoders(num, size, encoders) != Gdiplus::Ok) return false;
  for (UINT i = 0; i < num; ++i) {
    if (encoders[i].MimeType != nullptr && wcscmp(encoders[i].MimeType, L"image/jpeg") == 0) {
      clsid = encoders[i].Clsid;
      return true;
    }
  }
  return false;
}

int ClampInt(double value, int lo, int hi) {
  if (!std::isfinite(value)) return lo;
  return std::max(lo, std::min(hi, static_cast<int>(std::lround(value))));
}

bool GetCachedJpegEncoderClsid(CLSID& clsid) {
  static std::once_flag once;
  static bool ready = false;
  static CLSID cached{};
  std::call_once(once, [] { ready = GetJpegEncoderClsid(cached); });
  if (ready) clsid = cached;
  return ready;
}

}  // namespace

ScreenStreamer::ScreenStreamer(SendCallback send) : send_(std::move(send)) {
  thread_ = std::thread([this] { ThreadMain(); });
}

ScreenStreamer::~ScreenStreamer() { Shutdown(); }

void ScreenStreamer::StartFromMessage(const nlohmann::json& message) {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (message.contains("intervalMs") && message["intervalMs"].is_number()) {
      intervalMs_ = ClampInt(message["intervalMs"].get<double>(), 400, 10000);
    }
    if (message.contains("width") && message["width"].is_number()) {
      width_ = ClampInt(message["width"].get<double>(), 160, kMaxWidth);
    }
    if (message.contains("quality") && message["quality"].is_number()) {
      quality_ = ClampInt(message["quality"].get<double>(), 20, 50);
    }
    running_ = true;
    restart_ = true;
  }
  cv_.notify_all();
}

void ScreenStreamer::Stop() {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    running_ = false;
  }
  cv_.notify_all();
}

void ScreenStreamer::Shutdown() {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stopping_ = true;
    running_ = false;
  }
  cv_.notify_all();
  if (thread_.joinable()) thread_.join();
}

void ScreenStreamer::ThreadMain() {
  Gdiplus::GdiplusStartupInput gdiInput;
  ULONG_PTR gdiToken = 0;
  const bool gdiOk = Gdiplus::GdiplusStartup(&gdiToken, &gdiInput, nullptr) == Gdiplus::Ok;
  if (!gdiOk) Log::Info("screen capture: GDI+ startup failed");
  const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool comOk = SUCCEEDED(comHr);
  CLSID jpegClsid{};
  bool jpegReady = false;
  if (gdiOk) jpegReady = GetJpegEncoderClsid(jpegClsid);
  if (gdiOk && !jpegReady) Log::Info("screen capture: JPEG encoder not found");

  for (;;) {
    {
      std::unique_lock<std::mutex> lock(mutex_);
      cv_.wait(lock, [this] { return stopping_ || running_; });
      if (stopping_) break;
      restart_ = false;
    }
    if (gdiOk && jpegReady) {
      int width, quality, interval;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        width = width_;
        quality = quality_;
        interval = intervalMs_;
      }
      nlohmann::json frame;
      if (CaptureFrame(width, quality, frame)) {
        bool stillWanted = false;
        {
          std::lock_guard<std::mutex> lock(mutex_);
          stillWanted = running_ && !stopping_;
        }
        if (stillWanted && send_) {
          try {
            send_(frame);
          } catch (...) {
          }
        }
      }
      std::unique_lock<std::mutex> lock(mutex_);
      cv_.wait_for(lock, std::chrono::milliseconds(interval),
                   [this] { return stopping_ || !running_ || restart_; });
      if (stopping_) break;
      if (!running_) continue;
      if (restart_) {
        restart_ = false;
        continue;
      }
    } else {
      // Capture is unavailable (no GDI+ / session); wait for a stop/start edge
      // so a screen:start does not spin this thread.
      std::unique_lock<std::mutex> lock(mutex_);
      cv_.wait(lock, [this] { return stopping_ || !running_ || restart_; });
      if (stopping_) break;
      if (!running_) continue;
    }
  }

  if (comOk) CoUninitialize();
  if (gdiOk) Gdiplus::GdiplusShutdown(gdiToken);
}

bool ScreenStreamer::CaptureFrame(int requestedWidth, int quality, nlohmann::json& frame) {
  const int screenW = GetSystemMetrics(SM_CXSCREEN);
  const int screenH = GetSystemMetrics(SM_CYSCREEN);
  if (screenW <= 0 || screenH <= 0) return false;

  const double aspect = static_cast<double>(screenH) / static_cast<double>(screenW);
  int targetWidth = std::max(160, std::min(kMaxWidth, requestedWidth));
  int targetHeight = static_cast<int>(std::lround(static_cast<double>(targetWidth) * aspect));
  if (targetHeight > kMaxHeight) {
    targetHeight = kMaxHeight;
    targetWidth = static_cast<int>(std::lround(static_cast<double>(targetHeight) / aspect));
  }
  targetWidth = std::max(1, std::min(kMaxWidth, targetWidth));
  targetHeight = std::max(1, std::min(kMaxHeight, targetHeight));

  HDC screenDC = GetDC(nullptr);
  if (screenDC == nullptr) return false;
  HDC memDC = CreateCompatibleDC(screenDC);
  if (memDC == nullptr) {
    ReleaseDC(nullptr, screenDC);
    return false;
  }

  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = targetWidth;
  bmi.bmiHeader.biHeight = -targetHeight;  // top-down DIB
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 24;
  bmi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HBITMAP dib = CreateDIBSection(screenDC, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
  if (dib == nullptr || bits == nullptr) {
    if (dib != nullptr) DeleteObject(dib);
    DeleteDC(memDC);
    ReleaseDC(nullptr, screenDC);
    return false;
  }

  HGDIOBJ oldBitmap = SelectObject(memDC, dib);
  SetStretchBltMode(memDC, HALFTONE);
  SetBrushOrgEx(memDC, 0, 0, nullptr);
  const BOOL blt = StretchBlt(memDC, 0, 0, targetWidth, targetHeight, screenDC, 0, 0, screenW,
                              screenH, SRCCOPY);
  SelectObject(memDC, oldBitmap);
  DeleteDC(memDC);
  ReleaseDC(nullptr, screenDC);

  bool ok = false;
  if (blt) {
    const int stride = ((targetWidth * 3) + 3) & ~3;
    Gdiplus::Bitmap bitmap(targetWidth, targetHeight, stride, PixelFormat24bppRGB,
                           static_cast<BYTE*>(bits));
    if (bitmap.GetLastStatus() == Gdiplus::Ok) {
      CLSID jpegClsid{};
      if (GetCachedJpegEncoderClsid(jpegClsid)) {
        ULONG qualityValue = static_cast<ULONG>(std::max(20, std::min(50, quality)));
        Gdiplus::EncoderParameters params{};
        params.Count = 1;
        params.Parameter[0].Guid = Gdiplus::EncoderQuality;
        params.Parameter[0].Type = Gdiplus::EncoderParameterValueTypeLong;
        params.Parameter[0].NumberOfValues = 1;
        params.Parameter[0].Value = &qualityValue;

        IStream* stream = nullptr;
        if (CreateStreamOnHGlobal(nullptr, TRUE, &stream) == S_OK && stream != nullptr) {
          if (bitmap.Save(stream, &jpegClsid, &params) == Gdiplus::Ok) {
            STATSTG stat{};
            if (SUCCEEDED(stream->Stat(&stat, STATFLAG_NONAME)) && stat.cbSize.QuadPart > 0 &&
                stat.cbSize.QuadPart < 8 * 1024 * 1024) {
              LARGE_INTEGER zero{};
              stream->Seek(zero, STREAM_SEEK_SET, nullptr);
              std::vector<unsigned char> jpeg(static_cast<size_t>(stat.cbSize.QuadPart));
              ULONG read = 0;
              if (SUCCEEDED(stream->Read(jpeg.data(), static_cast<ULONG>(jpeg.size()), &read)) && read > 0) {
                frame = nlohmann::json::object();
                frame["type"] = "screen";
                frame["jpeg"] = Base64Encode(jpeg.data(), read);
                frame["w"] = targetWidth;
                frame["h"] = targetHeight;
                frame["ts"] = IsoFromMs(NowMs());
                ok = true;
              }
            }
          }
          stream->Release();
        }
      }
    }
  }

  DeleteObject(dib);
  return ok;
}
