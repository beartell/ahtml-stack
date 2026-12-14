#include "../include/dvcr.h"
#include "dvcr_json.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void dvcr_free(char *ptr) {
    free(ptr);
}

/* ======================== Pure C11 SHA-256 (FIPS 180-4) ======================== */

static const uint32_t SHA256_K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static inline uint32_t rotr32(uint32_t x, unsigned int n) {
    return (x >> n) | (x << (32u - n));
}

static void sha256_compress(uint32_t state[8], const uint8_t block[64]) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
        w[i] = ((uint32_t)block[i * 4] << 24) |
               ((uint32_t)block[i * 4 + 1] << 16) |
               ((uint32_t)block[i * 4 + 2] << 8) |
               ((uint32_t)block[i * 4 + 3]);
    }
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
    uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        uint32_t ch = (e & f) ^ ((~e) & g);
        uint32_t temp1 = h + S1 + ch + SHA256_K[i] + w[i];
        uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t temp2 = S0 + maj;
        h = g; g = f; f = e; e = d + temp1;
        d = c; c = b; b = a; a = temp1 + temp2;
    }
    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

static void sha256_raw(const uint8_t *data, size_t len, uint8_t out[32]) {
    uint32_t state[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
    };
    size_t i = 0;
    while (i + 64 <= len) {
        sha256_compress(state, data + i);
        i += 64;
    }
    uint8_t pad[128];
    memset(pad, 0, sizeof(pad));
    size_t rem = len - i;
    if (rem > 0) memcpy(pad, data + i, rem);
    pad[rem] = 0x80;
    size_t pad_len = (rem < 56) ? 64 : 128;
    uint64_t bit_len = (uint64_t)len * 8u;
    for (int k = 0; k < 8; k++) {
        pad[pad_len - 1 - k] = (uint8_t)(bit_len >> (k * 8));
    }
    sha256_compress(state, pad);
    if (pad_len == 128) sha256_compress(state, pad + 64);
    for (int k = 0; k < 8; k++) {
        out[k * 4]     = (uint8_t)(state[k] >> 24);
        out[k * 4 + 1] = (uint8_t)(state[k] >> 16);
        out[k * 4 + 2] = (uint8_t)(state[k] >> 8);
        out[k * 4 + 3] = (uint8_t)(state[k]);
    }
}

static char *to_hex(const uint8_t *bytes, size_t n) {
    static const char HEX[] = "0123456789abcdef";
    char *out = (char *)malloc(n * 2 + 1);
    for (size_t i = 0; i < n; i++) {
        out[i * 2]     = HEX[(bytes[i] >> 4) & 0xF];
        out[i * 2 + 1] = HEX[bytes[i] & 0xF];
    }
    out[n * 2] = '\0';
    return out;
}

char *dvcr_sha256_hex(const uint8_t *data, size_t len) {
    uint8_t digest[32];
    sha256_raw(data ? data : (const uint8_t *)"", len, digest);
    return to_hex(digest, 32);
}

char *dvcr_hmac_sha256_hex(const char *secret, const char *message) {
    const uint8_t *k = (const uint8_t *)(secret ? secret : "");
    size_t klen = strlen((const char *)k);
    const uint8_t *m = (const uint8_t *)(message ? message : "");
    size_t mlen = strlen((const char *)m);

    uint8_t key_block[64];
    memset(key_block, 0, sizeof(key_block));
    if (klen > 64) {
        sha256_raw(k, klen, key_block);
    } else if (klen > 0) {
        memcpy(key_block, k, klen);
    }

    uint8_t *inner = (uint8_t *)malloc(64 + mlen);
    for (int i = 0; i < 64; i++) inner[i] = key_block[i] ^ 0x36u;
    if (mlen > 0) memcpy(inner + 64, m, mlen);
    uint8_t inner_hash[32];
    sha256_raw(inner, 64 + mlen, inner_hash);
    free(inner);

    uint8_t outer[96];
    for (int i = 0; i < 64; i++) outer[i] = key_block[i] ^ 0x5cu;
    memcpy(outer + 64, inner_hash, 32);
    uint8_t final_hash[32];
    sha256_raw(outer, 96, final_hash);
    return to_hex(final_hash, 32);
}

int dvcr_constant_time_eq(const char *a, const char *b) {
    if (!a || !b) return 0;
    size_t la = strlen(a), lb = strlen(b);
    if (la != lb) return 0;
    unsigned char diff = 0;
    for (size_t i = 0; i < la; i++) {
        diff |= (unsigned char)(a[i] ^ b[i]);
    }
    return diff == 0 ? 1 : 0;
}

char *dvcr_canonical_json(const char *json_str) {
    JsonVal *v = json_parse(json_str ? json_str : "null");
    if (!v) return NULL;
    char *out = json_stringify(v, 1);
    json_free(v);
    return out;
}

char *dvcr_hash_args(const char *args_json) {
    char *canon = dvcr_canonical_json(args_json ? args_json : "{}");
    if (!canon) return NULL;
    char *h = dvcr_sha256_hex((const uint8_t *)canon, strlen(canon));
    free(canon);
    return h;
}

char *dvcr_sign_approval(
    const char *secret,
    const char *tx_id,
    const char *call_id,
    const char *tool,
    const char *args_json,
    const char *actor,
    int64_t expires_at) {
    char *args_hash = dvcr_hash_args(args_json ? args_json : "{}");
    if (!args_hash) return NULL;

    JsonVal *payload = json_new_obj();
    json_obj_set(payload, "txId", json_new_str(tx_id ? tx_id : ""));
    json_obj_set(payload, "callId", json_new_str(call_id ? call_id : ""));
    json_obj_set(payload, "tool", json_new_str(tool ? tool : ""));
    json_obj_set(payload, "argsHash", json_new_str(args_hash));
    json_obj_set(payload, "actor", json_new_str((actor && actor[0]) ? actor : "anonymous"));
    json_obj_set(payload, "expiresAt", json_new_int(expires_at));
    free(args_hash);

    char *canon = json_stringify(payload, 1);
    json_free(payload);
    char *sig = dvcr_hmac_sha256_hex(secret, canon);
    free(canon);
    return sig;
}

int dvcr_verify_approval(
    const char *secret,
    const char *token,
    const char *tx_id,
    const char *call_id,
    const char *tool,
    const char *args_json,
    const char *actor,
    int64_t expires_at,
    int64_t now_ms) {
    if (!token || !token[0] || !secret || !secret[0]) return 0;
    if (now_ms > expires_at) return 0;
    char *expected = dvcr_sign_approval(secret, tx_id, call_id, tool, args_json, actor, expires_at);
    if (!expected) return 0;
    int ok = dvcr_constant_time_eq(token, expected);
    free(expected);
    return ok;
}

/* ======================== Base64URL + Pure C11 RS256 (BigUint) ======================== */

static int b64url_val(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-' || c == '+') return 62;
    if (c == '_' || c == '/') return 63;
    return -1;
}

static uint8_t *b64url_decode(const char *s, size_t len, size_t *out_len) {
    while (len > 0 && s[len - 1] == '=') len--;
    uint8_t *out = (uint8_t *)malloc((len * 3) / 4 + 4);
    size_t o = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 0; i < len; i++) {
        int v = b64url_val(s[i]);
        if (v < 0) {
            free(out);
            return NULL;
        }
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (uint8_t)((acc >> bits) & 0xFFu);
        }
    }
    *out_len = o;
    return out;
}

#define BU_MAX 260 /* up to 8320 bits — handles 4096-bit RSA squared */

typedef struct {
    uint32_t d[BU_MAX];
    size_t len;
} BigU;

static void bu_trim(BigU *a) {
    while (a->len > 0 && a->d[a->len - 1] == 0) a->len--;
}

static void bu_from_be(BigU *a, const uint8_t *bytes, size_t n) {
    memset(a, 0, sizeof(*a));
    for (size_t i = 0; i < n; i++) {
        size_t rev = n - 1 - i;
        size_t limb = rev / 4;
        size_t shift = (rev % 4) * 8;
        if (limb < BU_MAX) {
            a->d[limb] |= ((uint32_t)bytes[i]) << shift;
            if (limb + 1 > a->len) a->len = limb + 1;
        }
    }
    bu_trim(a);
}

static void bu_to_be(const BigU *a, uint8_t *out, size_t k) {
    memset(out, 0, k);
    for (size_t i = 0; i < k; i++) {
        size_t rev = k - 1 - i;
        size_t limb = rev / 4;
        size_t shift = (rev % 4) * 8;
        if (limb < a->len) {
            out[i] = (uint8_t)((a->d[limb] >> shift) & 0xFFu);
        }
    }
}

static int bu_cmp(const BigU *a, const BigU *b) {
    if (a->len != b->len) return a->len > b->len ? 1 : -1;
    for (size_t i = a->len; i > 0; i--) {
        if (a->d[i - 1] != b->d[i - 1]) {
            return a->d[i - 1] > b->d[i - 1] ? 1 : -1;
        }
    }
    return 0;
}

static void bu_sub_inplace(BigU *a, const BigU *b) {
    uint64_t borrow = 0;
    for (size_t i = 0; i < a->len; i++) {
        uint64_t av = a->d[i];
        uint64_t bv = (i < b->len) ? b->d[i] : 0;
        uint64_t sub = bv + borrow;
        if (av >= sub) {
            a->d[i] = (uint32_t)(av - sub);
            borrow = 0;
        } else {
            a->d[i] = (uint32_t)((1ULL << 32) + av - sub);
            borrow = 1;
        }
    }
    bu_trim(a);
}

static void bu_shl1(BigU *a, uint32_t bit) {
    uint32_t carry = bit & 1u;
    for (size_t i = 0; i < a->len; i++) {
        uint32_t nc = a->d[i] >> 31;
        a->d[i] = (a->d[i] << 1) | carry;
        carry = nc;
    }
    if (carry && a->len < BU_MAX) {
        a->d[a->len++] = carry;
    }
}

static size_t bu_bit_len(const BigU *a) {
    if (a->len == 0) return 0;
    uint32_t top = a->d[a->len - 1];
    size_t bits = (a->len - 1) * 32;
    while (top) {
        bits++;
        top >>= 1;
    }
    return bits;
}

static uint32_t bu_get_bit(const BigU *a, size_t idx) {
    size_t limb = idx / 32;
    if (limb >= a->len) return 0;
    return (a->d[limb] >> (idx % 32)) & 1u;
}

static void bu_mod(BigU *r, const BigU *a, const BigU *m) {
    memset(r, 0, sizeof(*r));
    if (bu_cmp(a, m) < 0) {
        *r = *a;
        return;
    }
    size_t bits = bu_bit_len(a);
    for (size_t i = bits; i > 0; i--) {
        bu_shl1(r, bu_get_bit(a, i - 1));
        if (bu_cmp(r, m) >= 0) {
            bu_sub_inplace(r, m);
        }
    }
}

static void bu_mulmod(BigU *out, const BigU *a, const BigU *b, const BigU *m) {
    BigU prod;
    memset(&prod, 0, sizeof(prod));
    for (size_t i = 0; i < a->len; i++) {
        uint64_t carry = 0;
        for (size_t j = 0; j < b->len; j++) {
            if (i + j >= BU_MAX) break;
            uint64_t v = (uint64_t)a->d[i] * (uint64_t)b->d[j] + (uint64_t)prod.d[i + j] + carry;
            prod.d[i + j] = (uint32_t)(v & 0xFFFFFFFFULL);
            carry = v >> 32;
        }
        size_t idx = i + b->len;
        while (carry && idx < BU_MAX) {
            uint64_t v = (uint64_t)prod.d[idx] + carry;
            prod.d[idx] = (uint32_t)(v & 0xFFFFFFFFULL);
            carry = v >> 32;
            idx++;
        }
    }
    prod.len = (a->len + b->len < BU_MAX) ? (a->len + b->len) : BU_MAX;
    bu_trim(&prod);
    bu_mod(out, &prod, m);
}

static void bu_modpow(BigU *res, const BigU *base, const BigU *exp, const BigU *m) {
    BigU acc, b;
    memset(&acc, 0, sizeof(acc));
    acc.d[0] = 1;
    acc.len = 1;
    bu_mod(&b, base, m);
    size_t bits = bu_bit_len(exp);
    for (size_t i = 0; i < bits; i++) {
        if (bu_get_bit(exp, i)) {
            BigU tmp;
            bu_mulmod(&tmp, &acc, &b, m);
            acc = tmp;
        }
        if (i + 1 < bits) {
            BigU sq;
            bu_mulmod(&sq, &b, &b, m);
            b = sq;
        }
    }
    *res = acc;
}

static int verify_rs256_jwk(
    const uint8_t *signing_input, size_t signing_len,
    const uint8_t *sig_bytes, size_t sig_len,
    const char *n_b64, const char *e_b64) {
    size_t n_len = 0, e_len = 0;
    uint8_t *n_raw = b64url_decode(n_b64, strlen(n_b64), &n_len);
    uint8_t *e_raw = b64url_decode(e_b64, strlen(e_b64), &e_len);
    if (!n_raw || !e_raw || n_len < 64 || e_len == 0) {
        free(n_raw); free(e_raw);
        return 0;
    }
    /* Strip leading zero padding if any on modulus */
    const uint8_t *n_ptr = n_raw;
    size_t k = n_len;
    while (k > 0 && *n_ptr == 0) { n_ptr++; k--; }
    if (k < 64 || sig_len != k) {
        free(n_raw); free(e_raw);
        return 0;
    }

    BigU n_bu, e_bu, s_bu, m_bu;
    bu_from_be(&n_bu, n_ptr, k);
    bu_from_be(&e_bu, e_raw, e_len);
    bu_from_be(&s_bu, sig_bytes, sig_len);
    free(n_raw);
    free(e_raw);

    if (bu_cmp(&s_bu, &n_bu) >= 0) return 0;
    bu_modpow(&m_bu, &s_bu, &e_bu, &n_bu);

    uint8_t *em = (uint8_t *)malloc(k);
    bu_to_be(&m_bu, em, k);

    static const uint8_t DIGEST_INFO_PREFIX[19] = {
        0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86,
        0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05,
        0x00, 0x04, 0x20
    };
    uint8_t digest[32];
    sha256_raw(signing_input, signing_len, digest);

    /* Expected EM: 0x00 || 0x01 || 0xFF...0xFF (at least 8) || 0x00 || DigestInfo || digest */
    size_t t_len = 19 + 32;
    if (k < t_len + 11) {
        free(em);
        return 0;
    }
    size_t ps_len = k - t_len - 3;
    int ok = 1;
    if (em[0] != 0x00 || em[1] != 0x01) ok = 0;
    for (size_t i = 0; i < ps_len; i++) {
        if (em[2 + i] != 0xFF) ok = 0;
    }
    if (em[2 + ps_len] != 0x00) ok = 0;
    if (memcmp(em + 3 + ps_len, DIGEST_INFO_PREFIX, 19) != 0) ok = 0;
    unsigned char diff = 0;
    for (size_t i = 0; i < 32; i++) {
        diff |= (unsigned char)(em[3 + ps_len + 19 + i] ^ digest[i]);
    }
    if (diff != 0) ok = 0;
    free(em);
    return ok;
}

static char *dup_str(const char *s) {
    size_t n = strlen(s);
    char *p = (char *)malloc(n + 1);
    memcpy(p, s, n + 1);
    return p;
}

int dvcr_verify_rs256_jwt(
    const char *jwt,
    const char *jwks_json,
    const char *expected_iss,
    const char *expected_aud,
    int64_t now_sec,
    char **actor_out,
    char **err_out) {
    if (actor_out) *actor_out = NULL;
    if (err_out) *err_out = NULL;
    if (!jwt || !jwks_json) {
        if (err_out) *err_out = dup_str("missing token or jwks");
        return 0;
    }
    const char *dot1 = strchr(jwt, '.');
    if (!dot1) {
        if (err_out) *err_out = dup_str("malformed jwt");
        return 0;
    }
    const char *dot2 = strchr(dot1 + 1, '.');
    if (!dot2 || strchr(dot2 + 1, '.') != NULL) {
        if (err_out) *err_out = dup_str("malformed jwt");
        return 0;
    }

    size_t h_len = 0, p_len = 0, s_len = 0;
    uint8_t *h_raw = b64url_decode(jwt, (size_t)(dot1 - jwt), &h_len);
    uint8_t *p_raw = b64url_decode(dot1 + 1, (size_t)(dot2 - dot1 - 1), &p_len);
    uint8_t *s_raw = b64url_decode(dot2 + 1, strlen(dot2 + 1), &s_len);
    if (!h_raw || !p_raw || !s_raw) {
        free(h_raw); free(p_raw); free(s_raw);
        if (err_out) *err_out = dup_str("invalid base64url");
        return 0;
    }

    JsonVal *hdr = json_parse_n((const char *)h_raw, h_len);
    JsonVal *pld = json_parse_n((const char *)p_raw, p_len);
    free(h_raw);
    free(p_raw);
    if (!hdr || hdr->type != J_OBJ || !pld || pld->type != J_OBJ) {
        json_free(hdr); json_free(pld); free(s_raw);
        if (err_out) *err_out = dup_str("invalid jwt json");
        return 0;
    }

    const char *alg = json_obj_get_str(hdr, "alg");
    if (!alg || strcmp(alg, "RS256") != 0) {
        json_free(hdr); json_free(pld); free(s_raw);
        if (err_out) *err_out = dup_str("unsupported alg: must be RS256");
        return 0;
    }

    JsonVal *exp_v = json_obj_get(pld, "exp");
    if (!exp_v || exp_v->type != J_NUM || now_sec >= (int64_t)exp_v->num_val) {
        json_free(hdr); json_free(pld); free(s_raw);
        if (err_out) *err_out = dup_str("token expired");
        return 0;
    }
    JsonVal *nbf_v = json_obj_get(pld, "nbf");
    if (nbf_v && nbf_v->type == J_NUM && now_sec < (int64_t)nbf_v->num_val - 60) {
        json_free(hdr); json_free(pld); free(s_raw);
        if (err_out) *err_out = dup_str("token not yet valid");
        return 0;
    }
    if (expected_iss && expected_iss[0]) {
        const char *iss = json_obj_get_str(pld, "iss");
        if (!iss || strcmp(iss, expected_iss) != 0) {
            json_free(hdr); json_free(pld); free(s_raw);
            if (err_out) *err_out = dup_str("issuer mismatch");
            return 0;
        }
    }
    if (expected_aud && expected_aud[0]) {
        JsonVal *aud_v = json_obj_get(pld, "aud");
        int aud_ok = 0;
        if (aud_v && aud_v->type == J_STR && strcmp(aud_v->str_val, expected_aud) == 0) {
            aud_ok = 1;
        } else if (aud_v && aud_v->type == J_ARR) {
            for (size_t i = 0; i < aud_v->arr_len; i++) {
                if (aud_v->arr_items[i]->type == J_STR &&
                    strcmp(aud_v->arr_items[i]->str_val, expected_aud) == 0) {
                    aud_ok = 1;
                    break;
                }
            }
        }
        if (!aud_ok) {
            json_free(hdr); json_free(pld); free(s_raw);
            if (err_out) *err_out = dup_str("audience mismatch");
            return 0;
        }
    }

    JsonVal *jwks = json_parse(jwks_json);
    JsonVal *keys = jwks ? json_obj_get(jwks, "keys") : NULL;
    if (!keys || keys->type != J_ARR) {
        json_free(jwks); json_free(hdr); json_free(pld); free(s_raw);
        if (err_out) *err_out = dup_str("invalid jwks");
        return 0;
    }

    const char *kid = json_obj_get_str(hdr, "kid");
    size_t signing_len = (size_t)(dot2 - jwt);
    int verified = 0;

    for (size_t i = 0; i < keys->arr_len; i++) {
        JsonVal *k = keys->arr_items[i];
        if (!k || k->type != J_OBJ) continue;
        const char *kty = json_obj_get_str(k, "kty");
        if (!kty || strcmp(kty, "RSA") != 0) continue;
        if (kid && kid[0]) {
            const char *kkid = json_obj_get_str(k, "kid");
            if (!kkid || strcmp(kkid, kid) != 0) continue;
        }
        const char *n_b64 = json_obj_get_str(k, "n");
        const char *e_b64 = json_obj_get_str(k, "e");
        if (!n_b64 || !e_b64) continue;
        if (verify_rs256_jwk((const uint8_t *)jwt, signing_len, s_raw, s_len, n_b64, e_b64)) {
            verified = 1;
            break;
        }
    }

    free(s_raw);
    json_free(jwks);
    json_free(hdr);

    if (!verified) {
        json_free(pld);
        if (err_out) *err_out = dup_str("rs256 signature verification failed");
        return 0;
    }

    const char *actor = json_obj_get_str(pld, "preferred_username");
    if (!actor || !actor[0]) actor = json_obj_get_str(pld, "email");
    if (!actor || !actor[0]) actor = json_obj_get_str(pld, "sub");
    if (!actor || !actor[0]) actor = "oidc-user";
    if (actor_out) *actor_out = dup_str(actor);
    json_free(pld);
    return 1;
}
