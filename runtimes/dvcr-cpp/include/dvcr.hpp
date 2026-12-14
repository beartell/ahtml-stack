#pragma once

#include <cstdint>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "dvcr.h"

namespace dvcr {

struct FreeDeleter {
    void operator()(char *p) const noexcept { dvcr_free(p); }
};
using UniqueCStr = std::unique_ptr<char, FreeDeleter>;

inline std::string take_string(char *raw) {
    if (!raw) return {};
    UniqueCStr guard(raw);
    return std::string(guard.get());
}

inline std::string canonical_json(const std::string &json_str) {
    return take_string(dvcr_canonical_json(json_str.c_str()));
}

inline std::string sha256_hex(std::string_view data) {
    return take_string(dvcr_sha256_hex(
        reinterpret_cast<const uint8_t *>(data.data()), data.size()));
}

inline std::string hmac_sha256_hex(const std::string &secret, const std::string &msg) {
    return take_string(dvcr_hmac_sha256_hex(secret.c_str(), msg.c_str()));
}

inline std::string hash_args(const std::string &args_json) {
    return take_string(dvcr_hash_args(args_json.c_str()));
}

class ApprovalSigner {
public:
    explicit ApprovalSigner(std::string secret) : secret_(std::move(secret)) {}

    std::string sign(
        const std::string &tx_id,
        const std::string &call_id,
        const std::string &tool,
        const std::string &args_json,
        const std::string &actor,
        int64_t expires_at) const {
        return take_string(dvcr_sign_approval(
            secret_.c_str(), tx_id.c_str(), call_id.c_str(),
            tool.c_str(), args_json.c_str(), actor.c_str(), expires_at));
    }

    bool verify(
        const std::string &token,
        const std::string &tx_id,
        const std::string &call_id,
        const std::string &tool,
        const std::string &args_json,
        const std::string &actor,
        int64_t expires_at,
        int64_t now_ms) const {
        return dvcr_verify_approval(
            secret_.c_str(), token.c_str(), tx_id.c_str(), call_id.c_str(),
            tool.c_str(), args_json.c_str(), actor.c_str(), expires_at, now_ms) != 0;
    }

private:
    std::string secret_;
};

class DlpRedactor {
public:
    static bool is_valid_tckn(const std::string &s) noexcept {
        return dvcr_is_valid_tckn(s.c_str()) != 0;
    }
    static bool is_valid_luhn(const std::string &s) noexcept {
        return dvcr_is_valid_luhn(s.c_str()) != 0;
    }
    static std::string redact_with_policy(const std::string &json_str, const std::string &policy_json = "") {
        return take_string(dvcr_redact_with_policy(
            json_str.c_str(), policy_json.empty() ? nullptr : policy_json.c_str()));
    }
};

class ToolValidator {
public:
    /* Returns std::nullopt when valid, or JSON array string of errors when invalid. */
    static std::optional<std::string> validate(const std::string &args_json, const std::string &schema_json) {
        char *err = dvcr_validate_tool_args(args_json.c_str(), schema_json.c_str());
        if (!err) return std::nullopt;
        return take_string(err);
    }
};

struct OidcResult {
    bool ok = false;
    std::string actor;
    std::string error;
};

class OidcVerifier {
public:
    static OidcResult verify_rs256(
        const std::string &jwt,
        const std::string &jwks_json,
        const std::string &expected_iss,
        const std::string &expected_aud,
        int64_t now_sec) {
        char *actor = nullptr;
        char *err = nullptr;
        int ok = dvcr_verify_rs256_jwt(
            jwt.c_str(), jwks_json.c_str(),
            expected_iss.empty() ? nullptr : expected_iss.c_str(),
            expected_aud.empty() ? nullptr : expected_aud.c_str(),
            now_sec, &actor, &err);
        OidcResult r;
        r.ok = (ok != 0);
        if (actor) r.actor = take_string(actor);
        if (err) r.error = take_string(err);
        return r;
    }
};

class SlotParser {
public:
    explicit SlotParser(
        const std::vector<std::string> &allowed_templates,
        const std::vector<std::string> &allowed_slots = {}) {
        std::vector<const char *> tptrs;
        tptrs.reserve(allowed_templates.size());
        for (const auto &s : allowed_templates) tptrs.push_back(s.c_str());

        std::vector<const char *> sptrs;
        sptrs.reserve(allowed_slots.size());
        for (const auto &s : allowed_slots) sptrs.push_back(s.c_str());

        handle_ = dvcr_slot_parser_new_ex(
            tptrs.empty() ? nullptr : tptrs.data(), tptrs.size(),
            sptrs.empty() ? nullptr : sptrs.data(), sptrs.size());
    }

    ~SlotParser() {
        if (handle_) dvcr_slot_parser_free(handle_);
    }

    SlotParser(const SlotParser &) = delete;
    SlotParser &operator=(const SlotParser &) = delete;

    SlotParser(SlotParser &&o) noexcept : handle_(o.handle_) { o.handle_ = nullptr; }
    SlotParser &operator=(SlotParser &&o) noexcept {
        if (this != &o) {
            if (handle_) dvcr_slot_parser_free(handle_);
            handle_ = o.handle_;
            o.handle_ = nullptr;
        }
        return *this;
    }

    std::string push(std::string_view chunk) {
        return take_string(dvcr_slot_parser_push(handle_, chunk.data(), chunk.size()));
    }

    std::string finalize() {
        return take_string(dvcr_slot_parser_finalize(handle_));
    }

private:
    dvcr_slot_parser_t *handle_ = nullptr;
};

} // namespace dvcr
