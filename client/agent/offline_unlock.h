#pragma once

#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#include <string>
#include <nlohmann/json.hpp>

namespace offline_unlock {
inline std::string Hex(const BYTE* data, size_t size) {
  constexpr char digits[] = "0123456789abcdef";
  std::string result;
  for (size_t i = 0; i < size; ++i) {
    result += digits[data[i] >> 4];
    result += digits[data[i] & 15];
  }
  return result;
}

inline std::string Decode(const std::string& hex) {
  if (hex.empty() || hex.size() % 2 || hex.find_first_not_of("0123456789abcdef") != std::string::npos) return {};
  DWORD size = static_cast<DWORD>(hex.size() / 2);
  std::string result(size, '\0');
  if (!CryptStringToBinaryA(hex.data(), static_cast<DWORD>(hex.size()), CRYPT_STRING_HEXRAW,
                            reinterpret_cast<BYTE*>(result.data()), &size, nullptr, nullptr)) return {};
  return result;
}

inline std::string Protect(const nlohmann::json& verifier) {
  if (!verifier.is_object()) return {};
  std::string data = verifier.dump();
  if (data.size() > 512) return {};
  DATA_BLOB in{static_cast<DWORD>(data.size()), reinterpret_cast<BYTE*>(data.data())}, out{};
  if (!CryptProtectData(&in, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out)) return {};
  auto result = Hex(out.pbData, out.cbData);
  LocalFree(out.pbData);
  return result;
}

inline bool Verify(const std::string& encrypted, std::string password) {
  if (password.size() < 4 || password.size() > 64 || password.find_first_not_of("0123456789") != std::string::npos ||
      encrypted.empty() || encrypted.size() > 8192) return false;
  auto blob = Decode(encrypted);
  DATA_BLOB in{static_cast<DWORD>(blob.size()), reinterpret_cast<BYTE*>(blob.data())}, out{};
  if (!CryptUnprotectData(&in, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out)) return false;
  auto v = nlohmann::json::parse(out.pbData, out.pbData + out.cbData, nullptr, false);
  LocalFree(out.pbData);
  if (!v.is_object() || !v["iterations"].is_number_unsigned() || !v["salt"].is_string() || !v["digest"].is_string()) return false;
  const auto rounds = v["iterations"].get<ULONGLONG>();
  auto salt = Decode(v["salt"].get<std::string>());
  const auto expected = Decode(v["digest"].get<std::string>());
  if (!rounds || rounds > 2000000 || salt.size() != 16 || expected.size() != 32) return false;
  BYTE key[32]{}, digest[32]{};
  BCRYPT_ALG_HANDLE alg = nullptr;
  if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, BCRYPT_ALG_HANDLE_HMAC_FLAG))) return false;
  auto status = BCryptDeriveKeyPBKDF2(alg, reinterpret_cast<BYTE*>(password.data()), static_cast<ULONG>(password.size()),
                                     reinterpret_cast<BYTE*>(salt.data()), 16, rounds, key, 32, 0);
  BCryptCloseAlgorithmProvider(alg, 0);
  if (BCRYPT_SUCCESS(status)) status = BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, key, 32, digest, 32);
  SecureZeroMemory(key, sizeof(key));
  if (!BCRYPT_SUCCESS(status)) return false;
  volatile BYTE diff = 0;
  for (size_t i = 0; i < 32; ++i) diff |= digest[i] ^ static_cast<BYTE>(expected[i]);
  return diff == 0;
}
}  // namespace offline_unlock
