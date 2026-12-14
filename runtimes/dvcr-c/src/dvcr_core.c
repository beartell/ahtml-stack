#include "../include/dvcr.h"
#include "dvcr_json.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ======================== 5-Rule Server-Side DLP Engine ======================== */

int dvcr_is_valid_tckn(const char *s) {
    if (!s || strlen(s) != 11) return 0;
    if (s[0] == '0') return 0;
    int d[11];
    for (int i = 0; i < 11; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
        d[i] = s[i] - '0';
    }
    int odd = d[0] + d[2] + d[4] + d[6] + d[8];
    int even = d[1] + d[3] + d[5] + d[7];
    int d10 = ((odd * 7 - even) % 10 + 10) % 10;
    if (d10 != d[9]) return 0;
    int sum = 0;
    for (int i = 0; i < 10; i++) sum += d[i];
    return (sum % 10) == d[10] ? 1 : 0;
}

int dvcr_is_valid_luhn(const char *s) {
    if (!s) return 0;
    int digits[32];
    int n = 0;
    for (size_t i = 0; s[i]; i++) {
        if (s[i] >= '0' && s[i] <= '9') {
            if (n >= 32) return 0;
            digits[n++] = s[i] - '0';
        }
    }
    if (n < 13 || n > 19) return 0;
    int sum = 0;
    int alt = 0;
    for (int i = n - 1; i >= 0; i--) {
        int d = digits[i];
        if (alt) {
            d *= 2;
            if (d > 9) d -= 9;
        }
        sum += d;
        alt = !alt;
    }
    return (sum % 10) == 0 ? 1 : 0;
}

static int is_alnum_c(char c) {
    return isalnum((unsigned char)c) != 0;
}
static int is_word_c(char c) {
    return isalnum((unsigned char)c) || c == '_';
}
static int is_b64url_c(char c) {
    return isalnum((unsigned char)c) || c == '_' || c == '-';
}

static int parse_octet(const char *s, size_t len, size_t *pos, int *val) {
    size_t start = *pos;
    int v = 0, digits = 0;
    while (*pos < len && isdigit((unsigned char)s[*pos]) && digits < 3) {
        v = v * 10 + (s[*pos] - '0');
        (*pos)++;
        digits++;
    }
    if (digits == 0 || v > 255) {
        *pos = start;
        return 0;
    }
    if (*pos < len && isdigit((unsigned char)s[*pos])) {
        *pos = start;
        return 0;
    }
    *val = v;
    return 1;
}

/* Rule 1: Bearer / JWT / sk_ / sk- / ghp_ / AKIA */
static char *dlp_redact_secrets(const char *s, int *count) {
    size_t len = strlen(s);
    StrBuf sb;
    sb_init(&sb);
    size_t i = 0;
    while (i < len) {
        /* Bearer <token> */
        if (i + 7 < len && strncasecmp(s + i, "Bearer ", 7) == 0) {
            size_t j = i + 7;
            while (j < len && (is_b64url_c(s[j]) || s[j] == '.' || s[j] == '+' || s[j] == '/' || s[j] == '=')) j++;
            if (j - (i + 7) >= 16) {
                sb_append(&sb, "[REDACTED:SECRET]");
                (*count)++;
                i = j;
                continue;
            }
        }
        /* JWT eyJ... */
        if ((i == 0 || !is_word_c(s[i - 1])) && i + 3 < len && memcmp(s + i, "eyJ", 3) == 0) {
            size_t j = i + 3;
            while (j < len && is_b64url_c(s[j])) j++;
            if (j - i >= 10 && j < len && s[j] == '.') {
                size_t p2 = j + 1;
                size_t k = p2;
                while (k < len && is_b64url_c(s[k])) k++;
                if (k - p2 >= 10 && k < len && s[k] == '.') {
                    size_t p3 = k + 1;
                    size_t m = p3;
                    while (m < len && is_b64url_c(s[m])) m++;
                    if (m - p3 >= 10) {
                        sb_append(&sb, "[REDACTED:SECRET]");
                        (*count)++;
                        i = m;
                        continue;
                    }
                }
            }
        }
        /* sk_live_ / sk_test_ / sk- / ghp_ / AKIA */
        if (i == 0 || !is_word_c(s[i - 1])) {
            size_t pfx = 0;
            int min_rest = 0;
            if (i + 8 < len && (memcmp(s + i, "sk_live_", 8) == 0 || memcmp(s + i, "sk_test_", 8) == 0)) {
                pfx = 8; min_rest = 6;
            } else if (i + 3 < len && memcmp(s + i, "sk-", 3) == 0) {
                pfx = 3; min_rest = 16;
            } else if (i + 4 < len && memcmp(s + i, "ghp_", 4) == 0) {
                pfx = 4; min_rest = 16;
            } else if (i + 4 < len && memcmp(s + i, "AKIA", 4) == 0) {
                pfx = 4; min_rest = 16;
            }
            if (pfx > 0) {
                size_t j = i + pfx;
                while (j < len && (is_b64url_c(s[j]) || (pfx == 4 && isupper((unsigned char)s[j])))) j++;
                if ((int)(j - (i + pfx)) >= min_rest) {
                    sb_append(&sb, "[REDACTED:SECRET]");
                    (*count)++;
                    i = j;
                    continue;
                }
            }
        }
        sb_append_char(&sb, s[i++]);
    }
    return sb_take(&sb);
}

/* Rule 2: IBAN */
static char *dlp_redact_iban(const char *s, int *count) {
    size_t len = strlen(s);
    StrBuf sb;
    sb_init(&sb);
    size_t i = 0;
    while (i < len) {
        if ((i == 0 || !is_alnum_c(s[i - 1])) &&
            i + 4 < len && isupper((unsigned char)s[i]) && isupper((unsigned char)s[i + 1]) &&
            isdigit((unsigned char)s[i + 2]) && isdigit((unsigned char)s[i + 3])) {
            size_t j = i + 4;
            int alnum_cnt = 4;
            size_t last_alnum = j;
            while (j < len) {
                if (isupper((unsigned char)s[j]) || isdigit((unsigned char)s[j])) {
                    alnum_cnt++;
                    j++;
                    last_alnum = j;
                    if (alnum_cnt > 34) break;
                } else if (s[j] == ' ' && j + 1 < len && (isupper((unsigned char)s[j + 1]) || isdigit((unsigned char)s[j + 1]))) {
                    j++;
                } else {
                    break;
                }
            }
            if (alnum_cnt >= 15 && alnum_cnt <= 34 && (last_alnum == len || !is_alnum_c(s[last_alnum]))) {
                sb_append(&sb, "[REDACTED:IBAN]");
                (*count)++;
                i = last_alnum;
                continue;
            }
        }
        sb_append_char(&sb, s[i++]);
    }
    return sb_take(&sb);
}

/* Rule 3: Credit card (Luhn 13-19 digits with optional space/hyphen) */
static char *dlp_redact_cards(const char *s, int *count) {
    size_t len = strlen(s);
    StrBuf sb;
    sb_init(&sb);
    size_t i = 0;
    while (i < len) {
        if ((i == 0 || !isdigit((unsigned char)s[i - 1])) && isdigit((unsigned char)s[i])) {
            size_t j = i;
            char buf[40];
            int blen = 0, dcnt = 0;
            size_t last_digit = i;
            while (j < len && blen < 38) {
                if (isdigit((unsigned char)s[j])) {
                    buf[blen++] = s[j];
                    dcnt++;
                    j++;
                    last_digit = j;
                } else if ((s[j] == ' ' || s[j] == '-') && j + 1 < len && isdigit((unsigned char)s[j + 1])) {
                    buf[blen++] = s[j++];
                } else {
                    break;
                }
            }
            buf[blen] = '\0';
            if (dcnt >= 13 && dcnt <= 19 && (last_digit == len || !isdigit((unsigned char)s[last_digit])) &&
                dvcr_is_valid_luhn(buf)) {
                sb_append(&sb, "[REDACTED:CARD]");
                (*count)++;
                i = last_digit;
                continue;
            }
        }
        sb_append_char(&sb, s[i++]);
    }
    return sb_take(&sb);
}

/* Rule 4: Turkish National ID (TCKN, 11 digits mod-10) */
static char *dlp_redact_tckn(const char *s, int *count) {
    size_t len = strlen(s);
    StrBuf sb;
    sb_init(&sb);
    size_t i = 0;
    while (i < len) {
        if ((i == 0 || !isdigit((unsigned char)s[i - 1])) &&
            i + 11 <= len && s[i] >= '1' && s[i] <= '9') {
            int all_d = 1;
            for (int k = 0; k < 11; k++) {
                if (!isdigit((unsigned char)s[i + k])) { all_d = 0; break; }
            }
            if (all_d && (i + 11 == len || !isdigit((unsigned char)s[i + 11]))) {
                char cand[12];
                memcpy(cand, s + i, 11);
                cand[11] = '\0';
                if (dvcr_is_valid_tckn(cand)) {
                    sb_append(&sb, "[REDACTED:TCKN]");
                    (*count)++;
                    i += 11;
                    continue;
                }
            }
        }
        sb_append_char(&sb, s[i++]);
    }
    return sb_take(&sb);
}

/* Rule 5: Private IPv4 (10.x, 192.168.x, 172.16-31.x) */
static char *dlp_redact_private_ip(const char *s, int *count) {
    size_t len = strlen(s);
    StrBuf sb;
    sb_init(&sb);
    size_t i = 0;
    while (i < len) {
        if ((i == 0 || (!isdigit((unsigned char)s[i - 1]) && s[i - 1] != '.')) &&
            isdigit((unsigned char)s[i])) {
            size_t pos = i;
            int a, b, c, d;
            if (parse_octet(s, len, &pos, &a) && pos < len && s[pos] == '.' && (++pos, 1) &&
                parse_octet(s, len, &pos, &b) && pos < len && s[pos] == '.' && (++pos, 1) &&
                parse_octet(s, len, &pos, &c) && pos < len && s[pos] == '.' && (++pos, 1) &&
                parse_octet(s, len, &pos, &d) &&
                (pos == len || (!isdigit((unsigned char)s[pos]) && s[pos] != '.'))) {
                int is_priv = (a == 10) ||
                              (a == 192 && b == 168) ||
                              (a == 172 && b >= 16 && b <= 31);
                if (is_priv) {
                    sb_append(&sb, "[REDACTED:PRIVATE_IP]");
                    (*count)++;
                    i = pos;
                    continue;
                }
            }
        }
        sb_append_char(&sb, s[i++]);
    }
    return sb_take(&sb);
}

static int policy_has_rule(const JsonVal *rules, const char *name) {
    if (!rules || rules->type != J_ARR) return 1;
    for (size_t i = 0; i < rules->arr_len; i++) {
        if (rules->arr_items[i]->type == J_STR && strcmp(rules->arr_items[i]->str_val, name) == 0) {
            return 1;
        }
    }
    return 0;
}

typedef struct {
    int enabled;
    int r_secret;
    int r_iban;
    int r_card;
    int r_tckn;
    int r_ip;
    int h_secret;
    int h_iban;
    int h_card;
    int h_tckn;
    int h_ip;
} DlpPolicyState;

static char *dlp_redact_string_policy(const char *input, DlpPolicyState *st) {
    char *cur = strdup(input ? input : "");
    if (!st->enabled) return cur;
    if (st->r_secret) { char *n = dlp_redact_secrets(cur, &st->h_secret); free(cur); cur = n; }
    if (st->r_iban)   { char *n = dlp_redact_iban(cur, &st->h_iban);       free(cur); cur = n; }
    if (st->r_card)   { char *n = dlp_redact_cards(cur, &st->h_card);      free(cur); cur = n; }
    if (st->r_tckn)   { char *n = dlp_redact_tckn(cur, &st->h_tckn);       free(cur); cur = n; }
    if (st->r_ip)     { char *n = dlp_redact_private_ip(cur, &st->h_ip);   free(cur); cur = n; }
    return cur;
}

static void dlp_walk_policy(JsonVal *v, DlpPolicyState *st) {
    if (!v || !st->enabled) return;
    if (v->type == J_STR) {
        char *red = dlp_redact_string_policy(v->str_val, st);
        free(v->str_val);
        v->str_val = red;
        v->str_len = strlen(red);
    } else if (v->type == J_ARR) {
        for (size_t i = 0; i < v->arr_len; i++) dlp_walk_policy(v->arr_items[i], st);
    } else if (v->type == J_OBJ) {
        for (size_t i = 0; i < v->obj_len; i++) dlp_walk_policy(v->obj_items[i].val, st);
    }
}

char *dvcr_redact_with_policy(const char *json_str, const char *policy_json) {
    DlpPolicyState st;
    memset(&st, 0, sizeof(st));
    st.enabled = 1;
    st.r_secret = st.r_iban = st.r_card = st.r_tckn = st.r_ip = 1;

    if (policy_json && policy_json[0]) {
        JsonVal *pol = json_parse(policy_json);
        if (pol && pol->type == J_OBJ) {
            JsonVal *en = json_obj_get(pol, "enabled");
            if (en && en->type == J_BOOL) st.enabled = en->bool_val;
            JsonVal *rules = json_obj_get(pol, "rules");
            if (rules && rules->type == J_ARR) {
                st.r_secret = policy_has_rule(rules, "secret_token");
                st.r_iban   = policy_has_rule(rules, "iban");
                st.r_card   = policy_has_rule(rules, "credit_card");
                st.r_tckn   = policy_has_rule(rules, "tr_tckn");
                st.r_ip     = policy_has_rule(rules, "private_ip");
            }
        }
        json_free(pol);
    }

    JsonVal *v = json_parse(json_str ? json_str : "null");
    if (!v) v = json_new_null();
    dlp_walk_policy(v, &st);

    JsonVal *hits = json_new_obj();
    if (st.h_secret > 0) json_obj_set(hits, "secret_token", json_new_int(st.h_secret));
    if (st.h_iban > 0)   json_obj_set(hits, "iban", json_new_int(st.h_iban));
    if (st.h_card > 0)   json_obj_set(hits, "credit_card", json_new_int(st.h_card));
    if (st.h_tckn > 0)   json_obj_set(hits, "tr_tckn", json_new_int(st.h_tckn));
    if (st.h_ip > 0)     json_obj_set(hits, "private_ip", json_new_int(st.h_ip));

    JsonVal *res = json_new_obj();
    json_obj_set(res, "redacted", v);
    json_obj_set(res, "hits", hits);
    json_obj_set(res, "total", json_new_int(st.h_secret + st.h_iban + st.h_card + st.h_tckn + st.h_ip));
    char *out = json_stringify(res, 0);
    json_free(res);
    return out;
}

char *dvcr_redact_string(const char *input, int *redaction_count_out) {
    int count = 0;
    char *s1 = dlp_redact_secrets(input ? input : "", &count);
    char *s2 = dlp_redact_iban(s1, &count); free(s1);
    char *s3 = dlp_redact_cards(s2, &count); free(s2);
    char *s4 = dlp_redact_tckn(s3, &count); free(s3);
    char *s5 = dlp_redact_private_ip(s4, &count); free(s4);
    if (redaction_count_out) *redaction_count_out = count;
    return s5;
}

static void redact_json_walk(JsonVal *v, int *total) {
    if (!v) return;
    if (v->type == J_STR) {
        int c = 0;
        char *red = dvcr_redact_string(v->str_val, &c);
        free(v->str_val);
        v->str_val = red;
        v->str_len = strlen(red);
        *total += c;
    } else if (v->type == J_ARR) {
        for (size_t i = 0; i < v->arr_len; i++) redact_json_walk(v->arr_items[i], total);
    } else if (v->type == J_OBJ) {
        for (size_t i = 0; i < v->obj_len; i++) redact_json_walk(v->obj_items[i].val, total);
    }
}

char *dvcr_redact_json(const char *json_str, int *redaction_count_out) {
    int total = 0;
    JsonVal *v = json_parse(json_str ? json_str : "null");
    if (!v) {
        if (redaction_count_out) *redaction_count_out = 0;
        return NULL;
    }
    redact_json_walk(v, &total);
    char *out = json_stringify(v, 0);
    json_free(v);
    if (redaction_count_out) *redaction_count_out = total;
    return out;
}

/* ======================== Tool Argument JSON Schema Pre-Validator ======================== */

static void validate_val(const JsonVal *val, const JsonVal *schema, const char *path, JsonVal *errs) {
    if (!schema || schema->type != J_OBJ) return;

    const char *t = json_obj_get_str(schema, "type");
    if (t) {
        int ok = 1;
        if (strcmp(t, "string") == 0) ok = (val && val->type == J_STR);
        else if (strcmp(t, "integer") == 0) ok = (val && val->type == J_NUM && floor(val->num_val) == val->num_val);
        else if (strcmp(t, "number") == 0) ok = (val && val->type == J_NUM);
        else if (strcmp(t, "boolean") == 0) ok = (val && val->type == J_BOOL);
        else if (strcmp(t, "array") == 0) ok = (val && val->type == J_ARR);
        else if (strcmp(t, "object") == 0) ok = (val && val->type == J_OBJ);
        if (!ok) {
            StrBuf sb; sb_init(&sb);
            sb_append_fmt(&sb, "%s must be of type %s", path, t);
            json_arr_push(errs, json_new_str(sb.data));
            sb_free(&sb);
            return;
        }
    }

    JsonVal *enum_v = json_obj_get(schema, "enum");
    if (enum_v && enum_v->type == J_ARR && val) {
        char *v_canon = json_stringify(val, 1);
        int found = 0;
        for (size_t i = 0; i < enum_v->arr_len; i++) {
            char *e_canon = json_stringify(enum_v->arr_items[i], 1);
            if (strcmp(v_canon, e_canon) == 0) found = 1;
            free(e_canon);
            if (found) break;
        }
        free(v_canon);
        if (!found) {
            StrBuf sb; sb_init(&sb);
            sb_append_fmt(&sb, "%s must be one of the allowed enum values", path);
            json_arr_push(errs, json_new_str(sb.data));
            sb_free(&sb);
        }
    }

    if (val && val->type == J_STR) {
        /* Count UTF-8 codepoints for minLength/maxLength */
        size_t cp_len = 0;
        for (size_t i = 0; i < val->str_len; i++) {
            if (((unsigned char)val->str_val[i] & 0xC0) != 0x80) cp_len++;
        }
        JsonVal *min_l = json_obj_get(schema, "minLength");
        if (min_l && min_l->type == J_NUM && (double)cp_len < min_l->num_val) {
            StrBuf sb; sb_init(&sb);
            sb_append_fmt(&sb, "%s length must be >= %.0f", path, min_l->num_val);
            json_arr_push(errs, json_new_str(sb.data));
            sb_free(&sb);
        }
        JsonVal *max_l = json_obj_get(schema, "maxLength");
        if (max_l && max_l->type == J_NUM && (double)cp_len > max_l->num_val) {
            StrBuf sb; sb_init(&sb);
            sb_append_fmt(&sb, "%s length must be <= %.0f", path, max_l->num_val);
            json_arr_push(errs, json_new_str(sb.data));
            sb_free(&sb);
        }
    }

    if (val && val->type == J_NUM) {
        JsonVal *min_v = json_obj_get(schema, "minimum");
        if (min_v && min_v->type == J_NUM && val->num_val < min_v->num_val) {
            StrBuf sb; sb_init(&sb);
            sb_append_fmt(&sb, "%s must be >= %g", path, min_v->num_val);
            json_arr_push(errs, json_new_str(sb.data));
            sb_free(&sb);
        }
        JsonVal *max_v = json_obj_get(schema, "maximum");
        if (max_v && max_v->type == J_NUM && val->num_val > max_v->num_val) {
            StrBuf sb; sb_init(&sb);
            sb_append_fmt(&sb, "%s must be <= %g", path, max_v->num_val);
            json_arr_push(errs, json_new_str(sb.data));
            sb_free(&sb);
        }
    }

    if (val && val->type == J_OBJ) {
        JsonVal *req = json_obj_get(schema, "required");
        if (req && req->type == J_ARR) {
            for (size_t i = 0; i < req->arr_len; i++) {
                if (req->arr_items[i]->type == J_STR) {
                    const char *rk = req->arr_items[i]->str_val;
                    if (!json_obj_get(val, rk)) {
                        StrBuf sb; sb_init(&sb);
                        sb_append_fmt(&sb, "missing required property: %s", rk);
                        json_arr_push(errs, json_new_str(sb.data));
                        sb_free(&sb);
                    }
                }
            }
        }
        JsonVal *props = json_obj_get(schema, "properties");
        JsonVal *add_p = json_obj_get(schema, "additionalProperties");
        if (add_p && add_p->type == J_BOOL && add_p->bool_val == 0) {
            for (size_t i = 0; i < val->obj_len; i++) {
                const char *k = val->obj_items[i].key;
                if (!props || !json_obj_get(props, k)) {
                    StrBuf sb; sb_init(&sb);
                    sb_append_fmt(&sb, "unexpected additional property: %s", k);
                    json_arr_push(errs, json_new_str(sb.data));
                    sb_free(&sb);
                }
            }
        }
        if (props && props->type == J_OBJ) {
            for (size_t i = 0; i < val->obj_len; i++) {
                const char *k = val->obj_items[i].key;
                JsonVal *ps = json_obj_get(props, k);
                if (ps) {
                    StrBuf np; sb_init(&np);
                    if (strcmp(path, "$") == 0) sb_append(&np, k);
                    else sb_append_fmt(&np, "%s.%s", path, k);
                    validate_val(val->obj_items[i].val, ps, np.data, errs);
                    sb_free(&np);
                }
            }
        }
    }

    if (val && val->type == J_ARR) {
        JsonVal *items = json_obj_get(schema, "items");
        if (items && items->type == J_OBJ) {
            for (size_t i = 0; i < val->arr_len; i++) {
                StrBuf np; sb_init(&np);
                sb_append_fmt(&np, "%s[%zu]", path, i);
                validate_val(val->arr_items[i], items, np.data, errs);
                sb_free(&np);
            }
        }
    }
}

char *dvcr_validate_tool_args(const char *args_json, const char *schema_json) {
    JsonVal *args = json_parse(args_json ? args_json : "null");
    JsonVal *schema = json_parse(schema_json ? schema_json : "{}");
    JsonVal *errs = json_new_arr();
    if (!args) {
        json_arr_push(errs, json_new_str("invalid JSON arguments"));
    } else if (schema) {
        validate_val(args, schema, "$", errs);
    }
    json_free(args);
    json_free(schema);
    if (errs->arr_len == 0) {
        json_free(errs);
        return NULL;
    }
    char *out = json_stringify(errs, 0);
    json_free(errs);
    return out;
}

/* ======================== Incremental Streaming JSON Slot Parser ======================== */

typedef struct {
    char *slot;
    char *delta;
} BufferedDelta;

struct dvcr_slot_parser {
    char **allowed;
    size_t allowed_len;
    char **allowed_slots;
    size_t allowed_slots_len;
    StrBuf raw;
    size_t pos;
    int errored;
    char *err_reason;

    char *template_id;
    int template_emitted;
    int in_slots;
    int slots_done;
    char *active_slot;
    StrBuf active_val;
    int in_string;
    int escaped;
    int unicode_rem;
    char unicode_hex[5];
    uint32_t pending_high_surrogate;

    /* Tracks already-completed slots */
    JsonVal *slots_obj;

    /* Deltas buffered if "slots" appeared before "template" */
    BufferedDelta *buffered;
    size_t buffered_len;
    size_t buffered_cap;

    /* State machine */
    int state;
    /*
     * 0: EXPECT_ROOT_OPEN
     * 1: ROOT_KEY_OR_END
     * 2: READING_ROOT_KEY
     * 3: EXPECT_ROOT_COLON
     * 4: EXPECT_TEMPLATE_VAL
     * 5: READING_TEMPLATE_VAL
     * 6: EXPECT_SLOTS_OPEN
     * 7: SLOT_KEY_OR_END
     * 8: READING_SLOT_KEY
     * 9: EXPECT_SLOT_COLON
     * 10: EXPECT_SLOT_VAL
     * 11: READING_SLOT_VAL
     * 12: SKIPPING_UNKNOWN_VAL
     * 13: DONE
     */
    StrBuf key_buf;
    StrBuf tpl_buf;
    int skip_depth;
    int skip_in_str;
    int skip_esc;
};

static int is_tpl_allowed(const dvcr_slot_parser_t *p, const char *tpl) {
    if (p->allowed_len == 0) return 1;
    for (size_t i = 0; i < p->allowed_len; i++) {
        if (strcmp(p->allowed[i], tpl) == 0) return 1;
    }
    return 0;
}

static int is_slot_allowed(const dvcr_slot_parser_t *p, const char *slot) {
    if (p->allowed_slots_len == 0) return 1;
    for (size_t i = 0; i < p->allowed_slots_len; i++) {
        if (strcmp(p->allowed_slots[i], slot) == 0) return 1;
    }
    return 0;
}

static void sp_emit_err(dvcr_slot_parser_t *p, JsonVal *events, const char *reason) {
    if (p->errored) return;
    p->errored = 1;
    p->err_reason = strdup(reason);
    JsonVal *e = json_new_obj();
    json_obj_set(e, "type", json_new_str("error"));
    json_obj_set(e, "reason", json_new_str(reason));
    json_arr_push(events, e);
}

static void sp_emit_delta(dvcr_slot_parser_t *p, JsonVal *events, const char *slot, const char *delta, size_t dlen) {
    if (dlen == 0) return;
    if (!p->template_emitted) {
        if (p->buffered_len == p->buffered_cap) {
            size_t nc = p->buffered_cap ? p->buffered_cap * 2 : 16;
            p->buffered = (BufferedDelta *)realloc(p->buffered, nc * sizeof(BufferedDelta));
            p->buffered_cap = nc;
        }
        p->buffered[p->buffered_len].slot = strdup(slot);
        char *d = (char *)malloc(dlen + 1);
        memcpy(d, delta, dlen);
        d[dlen] = '\0';
        p->buffered[p->buffered_len].delta = d;
        p->buffered_len++;
        return;
    }
    JsonVal *e = json_new_obj();
    json_obj_set(e, "type", json_new_str("delta"));
    json_obj_set(e, "slot", json_new_str(slot));
    json_obj_set(e, "delta", json_new_str_n(delta, dlen));
    json_arr_push(events, e);
}

static void sp_flush_buffered(dvcr_slot_parser_t *p, JsonVal *events) {
    for (size_t i = 0; i < p->buffered_len; i++) {
        JsonVal *e = json_new_obj();
        json_obj_set(e, "type", json_new_str("delta"));
        json_obj_set(e, "slot", json_new_str(p->buffered[i].slot));
        json_obj_set(e, "delta", json_new_str(p->buffered[i].delta));
        json_arr_push(events, e);
        free(p->buffered[i].slot);
        free(p->buffered[i].delta);
    }
    p->buffered_len = 0;
}

static int sp_hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Reads characters inside an open JSON string until closing quote or end of buffer.
 * Returns: 1 if closing quote found, 0 if need more bytes, -1 on error. */
static int sp_read_str_step(dvcr_slot_parser_t *p, StrBuf *accum, StrBuf *delta_out) {
    while (p->pos < p->raw.len) {
        unsigned char uc = (unsigned char)p->raw.data[p->pos];

        /* Hold back incomplete trailing UTF-8 multi-byte sequence */
        if (!p->escaped && p->unicode_rem == 0 && uc >= 0x80) {
            size_t need = 1;
            if ((uc & 0xE0) == 0xC0) need = 2;
            else if ((uc & 0xF0) == 0xE0) need = 3;
            else if ((uc & 0xF8) == 0xF0) need = 4;
            if (p->pos + need > p->raw.len) {
                return 0; /* wait for more bytes */
            }
            if (p->pending_high_surrogate) {
                json_append_utf8(accum, p->pending_high_surrogate);
                if (delta_out) json_append_utf8(delta_out, p->pending_high_surrogate);
                p->pending_high_surrogate = 0;
            }
            sb_append_mem(accum, p->raw.data + p->pos, need);
            if (delta_out) sb_append_mem(delta_out, p->raw.data + p->pos, need);
            p->pos += need;
            continue;
        }

        char c = (char)uc;
        p->pos++;

        if (p->unicode_rem > 0) {
            if (sp_hex(c) < 0) return -1;
            p->unicode_hex[4 - p->unicode_rem] = c;
            p->unicode_rem--;
            if (p->unicode_rem == 0) {
                p->unicode_hex[4] = '\0';
                uint32_t u = (uint32_t)strtoul(p->unicode_hex, NULL, 16);
                if (p->pending_high_surrogate) {
                    if (u >= 0xDC00 && u <= 0xDFFF) {
                        uint32_t cp = 0x10000 + (((p->pending_high_surrogate - 0xD800) << 10) | (u - 0xDC00));
                        json_append_utf8(accum, cp);
                        if (delta_out) json_append_utf8(delta_out, cp);
                        p->pending_high_surrogate = 0;
                    } else {
                        json_append_utf8(accum, p->pending_high_surrogate);
                        if (delta_out) json_append_utf8(delta_out, p->pending_high_surrogate);
                        p->pending_high_surrogate = 0;
                        if (u >= 0xD800 && u <= 0xDBFF) {
                            p->pending_high_surrogate = u;
                        } else {
                            json_append_utf8(accum, u);
                            if (delta_out) json_append_utf8(delta_out, u);
                        }
                    }
                } else if (u >= 0xD800 && u <= 0xDBFF) {
                    p->pending_high_surrogate = u;
                } else {
                    json_append_utf8(accum, u);
                    if (delta_out) json_append_utf8(delta_out, u);
                }
            }
            continue;
        }

        if (p->escaped) {
            p->escaped = 0;
            if (c == 'u') {
                p->unicode_rem = 4;
                continue;
            }
            if (p->pending_high_surrogate) {
                json_append_utf8(accum, p->pending_high_surrogate);
                if (delta_out) json_append_utf8(delta_out, p->pending_high_surrogate);
                p->pending_high_surrogate = 0;
            }
            char out_c = c;
            switch (c) {
                case '"': out_c = '"'; break;
                case '\\': out_c = '\\'; break;
                case '/': out_c = '/'; break;
                case 'b': out_c = '\b'; break;
                case 'f': out_c = '\f'; break;
                case 'n': out_c = '\n'; break;
                case 'r': out_c = '\r'; break;
                case 't': out_c = '\t'; break;
                default: return -1;
            }
            sb_append_char(accum, out_c);
            if (delta_out) sb_append_char(delta_out, out_c);
            continue;
        }

        if (c == '\\') {
            p->escaped = 1;
            continue;
        }
        if (c == '"') {
            if (p->pending_high_surrogate) {
                json_append_utf8(accum, p->pending_high_surrogate);
                if (delta_out) json_append_utf8(delta_out, p->pending_high_surrogate);
                p->pending_high_surrogate = 0;
            }
            return 1;
        }
        if (p->pending_high_surrogate) {
            json_append_utf8(accum, p->pending_high_surrogate);
            if (delta_out) json_append_utf8(delta_out, p->pending_high_surrogate);
            p->pending_high_surrogate = 0;
        }
        sb_append_char(accum, c);
        if (delta_out) sb_append_char(delta_out, c);
    }
    return 0;
}

static void sp_skip_ws(dvcr_slot_parser_t *p) {
    while (p->pos < p->raw.len) {
        char c = p->raw.data[p->pos];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') p->pos++;
        else break;
    }
}

dvcr_slot_parser_t *dvcr_slot_parser_new_ex(
    const char **allowed_templates, size_t count,
    const char **allowed_slots, size_t slot_count) {
    dvcr_slot_parser_t *p = (dvcr_slot_parser_t *)calloc(1, sizeof(dvcr_slot_parser_t));
    sb_init(&p->raw);
    sb_init(&p->key_buf);
    sb_init(&p->tpl_buf);
    sb_init(&p->active_val);
    p->slots_obj = json_new_obj();
    if (allowed_templates && count > 0) {
        p->allowed = (char **)malloc(count * sizeof(char *));
        p->allowed_len = count;
        for (size_t i = 0; i < count; i++) {
            p->allowed[i] = strdup(allowed_templates[i]);
        }
    }
    if (allowed_slots && slot_count > 0) {
        p->allowed_slots = (char **)malloc(slot_count * sizeof(char *));
        p->allowed_slots_len = slot_count;
        for (size_t i = 0; i < slot_count; i++) {
            p->allowed_slots[i] = strdup(allowed_slots[i]);
        }
    }
    return p;
}

dvcr_slot_parser_t *dvcr_slot_parser_new(const char **allowed_templates, size_t count) {
    return dvcr_slot_parser_new_ex(allowed_templates, count, NULL, 0);
}

char *dvcr_slot_parser_push(dvcr_slot_parser_t *p, const char *chunk, size_t len) {
    JsonVal *events = json_new_arr();
    if (!p || p->errored) {
        char *out = json_stringify(events, 0);
        json_free(events);
        return out;
    }
    if (chunk && len > 0) sb_append_mem(&p->raw, chunk, len);

    while (!p->errored && p->pos < p->raw.len) {
        switch (p->state) {
            case 0: /* EXPECT_ROOT_OPEN */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] != '{') {
                    sp_emit_err(p, events, "expected root '{'");
                    break;
                }
                p->pos++;
                p->state = 1;
                break;

            case 1: /* ROOT_KEY_OR_END */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] == ',') { p->pos++; break; }
                if (p->raw.data[p->pos] == '}') { p->pos++; p->state = 13; break; }
                if (p->raw.data[p->pos] != '"') {
                    sp_emit_err(p, events, "expected root key string");
                    break;
                }
                p->pos++;
                p->key_buf.len = 0;
                if (p->key_buf.data) p->key_buf.data[0] = '\0';
                p->state = 2;
                break;

            case 2: { /* READING_ROOT_KEY */
                int r = sp_read_str_step(p, &p->key_buf, NULL);
                if (r < 0) { sp_emit_err(p, events, "invalid escape in key"); break; }
                if (r == 0) goto done_loop;
                p->state = 3;
                break;
            }

            case 3: /* EXPECT_ROOT_COLON */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] != ':') {
                    sp_emit_err(p, events, "expected ':' after key");
                    break;
                }
                p->pos++;
                if (strcmp(p->key_buf.data, "template") == 0) p->state = 4;
                else if (strcmp(p->key_buf.data, "slots") == 0) p->state = 6;
                else {
                    p->skip_depth = 0;
                    p->skip_in_str = 0;
                    p->skip_esc = 0;
                    p->state = 12;
                }
                break;

            case 4: /* EXPECT_TEMPLATE_VAL */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] != '"') {
                    sp_emit_err(p, events, "template must be string");
                    break;
                }
                p->pos++;
                p->tpl_buf.len = 0;
                if (p->tpl_buf.data) p->tpl_buf.data[0] = '\0';
                p->state = 5;
                break;

            case 5: { /* READING_TEMPLATE_VAL */
                int r = sp_read_str_step(p, &p->tpl_buf, NULL);
                if (r < 0) { sp_emit_err(p, events, "invalid escape in template"); break; }
                if (r == 0) goto done_loop;
                if (!is_tpl_allowed(p, p->tpl_buf.data)) {
                    StrBuf msg; sb_init(&msg);
                    sb_append_fmt(&msg, "unauthorized template: %s", p->tpl_buf.data);
                    sp_emit_err(p, events, msg.data);
                    sb_free(&msg);
                    break;
                }
                free(p->template_id);
                p->template_id = strdup(p->tpl_buf.data);
                p->template_emitted = 1;
                JsonVal *te = json_new_obj();
                json_obj_set(te, "type", json_new_str("template"));
                json_obj_set(te, "template", json_new_str(p->template_id));
                json_arr_push(events, te);
                sp_flush_buffered(p, events);
                p->state = 1;
                break;
            }

            case 6: /* EXPECT_SLOTS_OPEN */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] != '{') {
                    sp_emit_err(p, events, "slots must be object");
                    break;
                }
                p->pos++;
                p->state = 7;
                break;

            case 7: /* SLOT_KEY_OR_END */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] == ',') { p->pos++; break; }
                if (p->raw.data[p->pos] == '}') { p->pos++; p->slots_done = 1; p->state = 1; break; }
                if (p->raw.data[p->pos] != '"') {
                    sp_emit_err(p, events, "expected slot name string");
                    break;
                }
                p->pos++;
                p->key_buf.len = 0;
                if (p->key_buf.data) p->key_buf.data[0] = '\0';
                p->state = 8;
                break;

            case 8: { /* READING_SLOT_KEY */
                int r = sp_read_str_step(p, &p->key_buf, NULL);
                if (r < 0) { sp_emit_err(p, events, "invalid escape in slot key"); break; }
                if (r == 0) goto done_loop;
                free(p->active_slot);
                p->active_slot = strdup(p->key_buf.data);
                p->state = 9;
                break;
            }

            case 9: /* EXPECT_SLOT_COLON */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] != ':') {
                    sp_emit_err(p, events, "expected ':' after slot name");
                    break;
                }
                p->pos++;
                p->state = 10;
                break;

            case 10: /* EXPECT_SLOT_VAL */
                sp_skip_ws(p);
                if (p->pos >= p->raw.len) break;
                if (p->raw.data[p->pos] != '"') {
                    sp_emit_err(p, events, "slot value must be string");
                    break;
                }
                p->pos++;
                p->active_val.len = 0;
                if (p->active_val.data) p->active_val.data[0] = '\0';
                p->state = 11;
                break;

            case 11: { /* READING_SLOT_VAL */
                StrBuf delta;
                sb_init(&delta);
                int r = sp_read_str_step(p, &p->active_val, &delta);
                int slot_ok = is_slot_allowed(p, p->active_slot);
                if (delta.len > 0 && slot_ok) {
                    sp_emit_delta(p, events, p->active_slot, delta.data, delta.len);
                }
                sb_free(&delta);
                if (r < 0) { sp_emit_err(p, events, "invalid escape in slot value"); break; }
                if (r == 0) goto done_loop;
                if (slot_ok) {
                    json_obj_set(p->slots_obj, p->active_slot, json_new_str_n(p->active_val.data, p->active_val.len));
                }
                p->state = 7;
                break;
            }

            case 12: { /* SKIPPING_UNKNOWN_VAL */
                sp_skip_ws(p);
                while (p->pos < p->raw.len) {
                    char c = p->raw.data[p->pos];
                    if (p->skip_in_str) {
                        p->pos++;
                        if (p->skip_esc) p->skip_esc = 0;
                        else if (c == '\\') p->skip_esc = 1;
                        else if (c == '"') p->skip_in_str = 0;
                        continue;
                    }
                    if (c == '"') { p->skip_in_str = 1; p->pos++; continue; }
                    if (c == '{' || c == '[') { p->skip_depth++; p->pos++; continue; }
                    if (c == '}' || c == ']') {
                        if (p->skip_depth == 0) {
                            p->state = 1;
                            break;
                        }
                        p->skip_depth--;
                        p->pos++;
                        if (p->skip_depth == 0) { p->state = 1; break; }
                        continue;
                    }
                    if (c == ',' && p->skip_depth == 0) {
                        p->state = 1;
                        break;
                    }
                    p->pos++;
                }
                break;
            }

            case 13: /* DONE */
                p->pos = p->raw.len;
                break;
        }
    }

done_loop:
    ;
    char *out = json_stringify(events, 0);
    json_free(events);
    return out;
}

char *dvcr_slot_parser_finalize(dvcr_slot_parser_t *p) {
    JsonVal *res = json_new_obj();
    if (!p) {
        json_obj_set(res, "ok", json_new_bool(0));
        json_obj_set(res, "reason", json_new_str("null parser"));
    } else if (p->errored) {
        json_obj_set(res, "ok", json_new_bool(0));
        json_obj_set(res, "reason", json_new_str(p->err_reason ? p->err_reason : "parser error"));
    } else if (p->state != 13 || !p->template_id || !p->slots_done) {
        json_obj_set(res, "ok", json_new_bool(0));
        json_obj_set(res, "reason", json_new_str("incomplete JSON stream"));
    } else {
        /* Double check full JSON validity */
        JsonVal *check = json_parse_n(p->raw.data, p->raw.len);
        if (!check || check->type != J_OBJ) {
            json_free(check);
            json_obj_set(res, "ok", json_new_bool(0));
            json_obj_set(res, "reason", json_new_str("invalid final JSON"));
        } else {
            json_free(check);
            json_obj_set(res, "ok", json_new_bool(1));
            json_obj_set(res, "template", json_new_str(p->template_id));
            json_obj_set(res, "slots", json_clone(p->slots_obj));
        }
    }
    char *out = json_stringify(res, 0);
    json_free(res);
    return out;
}

void dvcr_slot_parser_free(dvcr_slot_parser_t *p) {
    if (!p) return;
    for (size_t i = 0; i < p->allowed_len; i++) free(p->allowed[i]);
    free(p->allowed);
    for (size_t i = 0; i < p->allowed_slots_len; i++) free(p->allowed_slots[i]);
    free(p->allowed_slots);
    sb_free(&p->raw);
    sb_free(&p->key_buf);
    sb_free(&p->tpl_buf);
    sb_free(&p->active_val);
    free(p->err_reason);
    free(p->template_id);
    free(p->active_slot);
    json_free(p->slots_obj);
    for (size_t i = 0; i < p->buffered_len; i++) {
        free(p->buffered[i].slot);
        free(p->buffered[i].delta);
    }
    free(p->buffered);
    free(p);
}
