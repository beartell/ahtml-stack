#ifndef DVCR_H
#define DVCR_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * libdvcr — Zero-Dependency C11 Core for RFC-0001 v0.4 (DVCR Protocol)
 *
 * All char* return values allocated by libdvcr must be freed with dvcr_free().
 */

void dvcr_free(char *ptr);

/* Canonical JSON & Cryptography (FIPS 180-4 SHA-256, HMAC-SHA256) */
char *dvcr_canonical_json(const char *json_str);
char *dvcr_sha256_hex(const uint8_t *data, size_t len);
char *dvcr_hmac_sha256_hex(const char *secret, const char *message);
int dvcr_constant_time_eq(const char *a, const char *b);
char *dvcr_hash_args(const char *args_json);

/* Cryptographic HITL Approval Tokens */
char *dvcr_sign_approval(
    const char *secret,
    const char *tx_id,
    const char *call_id,
    const char *tool,
    const char *args_json,
    const char *actor,
    int64_t expires_at);

int dvcr_verify_approval(
    const char *secret,
    const char *token,
    const char *tx_id,
    const char *call_id,
    const char *tool,
    const char *args_json,
    const char *actor,
    int64_t expires_at,
    int64_t now_ms);

/* 5-Rule Server-Side DLP Engine */
int dvcr_is_valid_tckn(const char *s);
int dvcr_is_valid_luhn(const char *s);
char *dvcr_redact_string(const char *input, int *redaction_count_out);
char *dvcr_redact_json(const char *json_str, int *redaction_count_out);
/* Policy-driven DLP: policy_json = {"enabled":true,"rules":["secret_token","credit_card","tr_tckn","iban","private_ip"]}
 * Returns JSON object: {"redacted":<val>,"hits":{...},"total":N} */
char *dvcr_redact_with_policy(const char *json_str, const char *policy_json);

/* Deterministic Tool Argument JSON Schema Pre-Validator
 * Returns NULL when valid, or a JSON array string of error messages when invalid. */
char *dvcr_validate_tool_args(const char *args_json, const char *schema_json);

/* OIDC / JWKS RS256 Verification (Pure C11 PKCS#1 v1.5 SHA-256)
 * Returns 1 on success (sets *actor_out), 0 on failure (sets *err_out). */
int dvcr_verify_rs256_jwt(
    const char *jwt,
    const char *jwks_json,
    const char *expected_iss,
    const char *expected_aud,
    int64_t now_sec,
    char **actor_out,
    char **err_out);

/* Incremental Streaming JSON Slot Parser */
typedef struct dvcr_slot_parser dvcr_slot_parser_t;

dvcr_slot_parser_t *dvcr_slot_parser_new(const char **allowed_templates, size_t count);
dvcr_slot_parser_t *dvcr_slot_parser_new_ex(
    const char **allowed_templates, size_t tpl_count,
    const char **allowed_slots, size_t slot_count);
char *dvcr_slot_parser_push(dvcr_slot_parser_t *p, const char *chunk, size_t len);
char *dvcr_slot_parser_finalize(dvcr_slot_parser_t *p);
void dvcr_slot_parser_free(dvcr_slot_parser_t *p);

#ifdef __cplusplus
}
#endif

#endif /* DVCR_H */
