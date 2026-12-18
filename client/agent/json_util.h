#pragma once
#include <cmath>
#include <cstdlib>
#include <string>
#include <nlohmann/json.hpp>

// Small, defensive helpers for reading the (mostly server-authored) JSON.
namespace ju {

inline std::string String(const nlohmann::json& obj, const char* key, const std::string& fallback = std::string()) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  if (it == obj.end() || !it->is_string()) return fallback;
  return it->get<std::string>();
}

inline bool Truthy(const nlohmann::json& value) {
  if (value.is_null()) return false;
  if (value.is_boolean()) return value.get<bool>();
  if (value.is_number()) return value.get<double>() != 0.0;
  if (value.is_string()) return !value.get<std::string>().empty();
  return true;
}

inline bool Bool(const nlohmann::json& obj, const char* key, bool fallback = false) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  if (it == obj.end() || it->is_null()) return fallback;
  return Truthy(*it);
}

inline double Number(const nlohmann::json& obj, const char* key, double fallback = 0.0) {
  if (!obj.is_object()) return fallback;
  auto it = obj.find(key);
  if (it == obj.end() || it->is_null()) return fallback;
  if (it->is_number()) return it->get<double>();
  if (it->is_boolean()) return it->get<bool>() ? 1.0 : 0.0;
  if (it->is_string()) {
    const std::string text = it->get<std::string>();
    if (text.empty()) return 0.0;
    char* end = nullptr;
    double v = std::strtod(text.c_str(), &end);
    if (end != nullptr && *end == '\0' && std::isfinite(v)) return v;
  }
  return fallback;
}

inline nlohmann::json ValueOrNull(const nlohmann::json& obj, const char* key) {
  if (!obj.is_object()) return nullptr;
  auto it = obj.find(key);
  if (it == obj.end() || it->is_null()) return nullptr;
  if (it->is_string() && it->get<std::string>().empty()) return nullptr;
  return *it;
}

inline std::string ScalarToString(const nlohmann::json& value) {
  if (value.is_string()) return value.get<std::string>();
  if (value.is_number() || value.is_boolean()) return value.dump();
  return std::string();
}

inline std::string Dump(const nlohmann::json& value) {
  return value.dump(-1, ' ', false);
}

}  // namespace ju
