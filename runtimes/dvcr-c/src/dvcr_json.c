#include "dvcr_json.h"

#include <ctype.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void sb_init(StrBuf *sb) {
    sb->cap = 64;
    sb->len = 0;
    sb->data = (char *)malloc(sb->cap);
    if (sb->data) sb->data[0] = '\0';
}

void sb_free(StrBuf *sb) {
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

void sb_reserve(StrBuf *sb, size_t extra) {
    if (!sb->data) sb_init(sb);
    if (sb->len + extra + 1 <= sb->cap) return;
    size_t ncap = sb->cap ? sb->cap : 64;
    while (ncap < sb->len + extra + 1) ncap *= 2;
    char *nd = (char *)realloc(sb->data, ncap);
    if (!nd) return;
    sb->data = nd;
    sb->cap = ncap;
}

void sb_append_mem(StrBuf *sb, const char *s, size_t n) {
    if (!s || n == 0) return;
    sb_reserve(sb, n);
    memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

void sb_append(StrBuf *sb, const char *s) {
    if (!s) return;
    sb_append_mem(sb, s, strlen(s));
}

void sb_append_char(StrBuf *sb, char c) {
    sb_reserve(sb, 1);
    sb->data[sb->len++] = c;
    sb->data[sb->len] = '\0';
}

void sb_append_fmt(StrBuf *sb, const char *fmt, ...) {
    va_list ap, ap2;
    va_start(ap, fmt);
    va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (n > 0) {
        sb_reserve(sb, (size_t)n);
        vsnprintf(sb->data + sb->len, (size_t)n + 1, fmt, ap2);
        sb->len += (size_t)n;
    }
    va_end(ap2);
}

char *sb_take(StrBuf *sb) {
    if (!sb->data) {
        char *empty = (char *)malloc(1);
        empty[0] = '\0';
        return empty;
    }
    char *out = sb->data;
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
    return out;
}

static char *xstrdup_n(const char *s, size_t n) {
    char *p = (char *)malloc(n + 1);
    if (n > 0 && s) memcpy(p, s, n);
    p[n] = '\0';
    return p;
}

static char *xstrdup(const char *s) {
    return xstrdup_n(s ? s : "", s ? strlen(s) : 0);
}

JsonVal *json_new_null(void) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_NULL;
    return v;
}

JsonVal *json_new_bool(int b) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_BOOL;
    v->bool_val = b ? 1 : 0;
    return v;
}

JsonVal *json_new_num(double d) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_NUM;
    v->num_val = d;
    if (isfinite(d) && floor(d) == d && d >= -9007199254740991.0 && d <= 9007199254740991.0) {
        v->is_int = 1;
        v->int_val = (int64_t)d;
    }
    return v;
}

JsonVal *json_new_int(int64_t n) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_NUM;
    v->num_val = (double)n;
    v->is_int = 1;
    v->int_val = n;
    return v;
}

JsonVal *json_new_str_n(const char *s, size_t len) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_STR;
    v->str_val = xstrdup_n(s, len);
    v->str_len = len;
    return v;
}

JsonVal *json_new_str(const char *s) {
    return json_new_str_n(s ? s : "", s ? strlen(s) : 0);
}

JsonVal *json_new_arr(void) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_ARR;
    return v;
}

JsonVal *json_new_obj(void) {
    JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
    v->type = J_OBJ;
    return v;
}

void json_arr_push(JsonVal *arr, JsonVal *item) {
    if (!arr || arr->type != J_ARR || !item) return;
    if (arr->arr_len == arr->arr_cap) {
        size_t ncap = arr->arr_cap ? arr->arr_cap * 2 : 8;
        arr->arr_items = (JsonVal **)realloc(arr->arr_items, ncap * sizeof(JsonVal *));
        arr->arr_cap = ncap;
    }
    arr->arr_items[arr->arr_len++] = item;
}

void json_obj_set(JsonVal *obj, const char *key, JsonVal *val) {
    if (!obj || obj->type != J_OBJ || !key || !val) return;
    for (size_t i = 0; i < obj->obj_len; i++) {
        if (strcmp(obj->obj_items[i].key, key) == 0) {
            json_free(obj->obj_items[i].val);
            obj->obj_items[i].val = val;
            return;
        }
    }
    if (obj->obj_len == obj->obj_cap) {
        size_t ncap = obj->obj_cap ? obj->obj_cap * 2 : 8;
        obj->obj_items = (JsonKV *)realloc(obj->obj_items, ncap * sizeof(JsonKV));
        obj->obj_cap = ncap;
    }
    obj->obj_items[obj->obj_len].key = xstrdup(key);
    obj->obj_items[obj->obj_len].val = val;
    obj->obj_len++;
}

JsonVal *json_obj_get(const JsonVal *obj, const char *key) {
    if (!obj || obj->type != J_OBJ || !key) return NULL;
    for (size_t i = 0; i < obj->obj_len; i++) {
        if (strcmp(obj->obj_items[i].key, key) == 0) {
            return obj->obj_items[i].val;
        }
    }
    return NULL;
}

const char *json_obj_get_str(const JsonVal *obj, const char *key) {
    JsonVal *v = json_obj_get(obj, key);
    return (v && v->type == J_STR) ? v->str_val : NULL;
}

JsonVal *json_clone(const JsonVal *v) {
    if (!v) return NULL;
    switch (v->type) {
        case J_NULL: return json_new_null();
        case J_BOOL: return json_new_bool(v->bool_val);
        case J_NUM: return v->is_int ? json_new_int(v->int_val) : json_new_num(v->num_val);
        case J_STR: return json_new_str_n(v->str_val, v->str_len);
        case J_ARR: {
            JsonVal *a = json_new_arr();
            for (size_t i = 0; i < v->arr_len; i++) json_arr_push(a, json_clone(v->arr_items[i]));
            return a;
        }
        case J_OBJ: {
            JsonVal *o = json_new_obj();
            for (size_t i = 0; i < v->obj_len; i++) {
                json_obj_set(o, v->obj_items[i].key, json_clone(v->obj_items[i].val));
            }
            return o;
        }
    }
    return json_new_null();
}

void json_free(JsonVal *v) {
    if (!v) return;
    if (v->type == J_STR) {
        free(v->str_val);
    } else if (v->type == J_ARR) {
        for (size_t i = 0; i < v->arr_len; i++) json_free(v->arr_items[i]);
        free(v->arr_items);
    } else if (v->type == J_OBJ) {
        for (size_t i = 0; i < v->obj_len; i++) {
            free(v->obj_items[i].key);
            json_free(v->obj_items[i].val);
        }
        free(v->obj_items);
    }
    free(v);
}

void json_append_utf8(StrBuf *sb, uint32_t cp) {
    if (cp <= 0x7F) {
        sb_append_char(sb, (char)cp);
    } else if (cp <= 0x7FF) {
        sb_append_char(sb, (char)(0xC0 | (cp >> 6)));
        sb_append_char(sb, (char)(0x80 | (cp & 0x3F)));
    } else if (cp <= 0xFFFF) {
        sb_append_char(sb, (char)(0xE0 | (cp >> 12)));
        sb_append_char(sb, (char)(0x80 | ((cp >> 6) & 0x3F)));
        sb_append_char(sb, (char)(0x80 | (cp & 0x3F)));
    } else if (cp <= 0x10FFFF) {
        sb_append_char(sb, (char)(0xF0 | (cp >> 18)));
        sb_append_char(sb, (char)(0x80 | ((cp >> 12) & 0x3F)));
        sb_append_char(sb, (char)(0x80 | ((cp >> 6) & 0x3F)));
        sb_append_char(sb, (char)(0x80 | (cp & 0x3F)));
    }
}

typedef struct {
    const char *s;
    size_t len;
    size_t pos;
    int err;
} JParser;

static void jp_skip_ws(JParser *p) {
    while (p->pos < p->len) {
        char c = p->s[p->pos];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') p->pos++;
        else break;
    }
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int jp_parse_hex4(JParser *p, uint32_t *out) {
    if (p->pos + 4 > p->len) return 0;
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hex_val(p->s[p->pos + i]);
        if (h < 0) return 0;
        v = (v << 4) | (uint32_t)h;
    }
    p->pos += 4;
    *out = v;
    return 1;
}

static char *jp_parse_raw_str(JParser *p, size_t *out_len) {
    if (p->pos >= p->len || p->s[p->pos] != '"') {
        p->err = 1;
        return NULL;
    }
    p->pos++;
    StrBuf sb;
    sb_init(&sb);
    while (p->pos < p->len) {
        char c = p->s[p->pos++];
        if (c == '"') {
            *out_len = sb.len;
            return sb_take(&sb);
        }
        if (c == '\\') {
            if (p->pos >= p->len) {
                p->err = 1;
                sb_free(&sb);
                return NULL;
            }
            char e = p->s[p->pos++];
            switch (e) {
                case '"': sb_append_char(&sb, '"'); break;
                case '\\': sb_append_char(&sb, '\\'); break;
                case '/': sb_append_char(&sb, '/'); break;
                case 'b': sb_append_char(&sb, '\b'); break;
                case 'f': sb_append_char(&sb, '\f'); break;
                case 'n': sb_append_char(&sb, '\n'); break;
                case 'r': sb_append_char(&sb, '\r'); break;
                case 't': sb_append_char(&sb, '\t'); break;
                case 'u': {
                    uint32_t u1 = 0;
                    if (!jp_parse_hex4(p, &u1)) {
                        p->err = 1;
                        sb_free(&sb);
                        return NULL;
                    }
                    if (u1 >= 0xD800 && u1 <= 0xDBFF &&
                        p->pos + 6 <= p->len && p->s[p->pos] == '\\' && p->s[p->pos + 1] == 'u') {
                        size_t save = p->pos;
                        p->pos += 2;
                        uint32_t u2 = 0;
                        if (jp_parse_hex4(p, &u2) && u2 >= 0xDC00 && u2 <= 0xDFFF) {
                            uint32_t cp = 0x10000 + (((u1 - 0xD800) << 10) | (u2 - 0xDC00));
                            json_append_utf8(&sb, cp);
                        } else {
                            p->pos = save;
                            json_append_utf8(&sb, u1);
                        }
                    } else {
                        json_append_utf8(&sb, u1);
                    }
                    break;
                }
                default:
                    p->err = 1;
                    sb_free(&sb);
                    return NULL;
            }
        } else {
            sb_append_char(&sb, c);
        }
    }
    p->err = 1;
    sb_free(&sb);
    return NULL;
}

static JsonVal *jp_parse_val(JParser *p);

static JsonVal *jp_parse_arr(JParser *p) {
    p->pos++; /* '[' */
    JsonVal *arr = json_new_arr();
    jp_skip_ws(p);
    if (p->pos < p->len && p->s[p->pos] == ']') {
        p->pos++;
        return arr;
    }
    while (p->pos < p->len) {
        jp_skip_ws(p);
        JsonVal *v = jp_parse_val(p);
        if (!v || p->err) {
            json_free(v);
            json_free(arr);
            return NULL;
        }
        json_arr_push(arr, v);
        jp_skip_ws(p);
        if (p->pos < p->len && p->s[p->pos] == ',') {
            p->pos++;
            continue;
        }
        if (p->pos < p->len && p->s[p->pos] == ']') {
            p->pos++;
            return arr;
        }
        p->err = 1;
        json_free(arr);
        return NULL;
    }
    p->err = 1;
    json_free(arr);
    return NULL;
}

static JsonVal *jp_parse_obj(JParser *p) {
    p->pos++; /* '{' */
    JsonVal *obj = json_new_obj();
    jp_skip_ws(p);
    if (p->pos < p->len && p->s[p->pos] == '}') {
        p->pos++;
        return obj;
    }
    while (p->pos < p->len) {
        jp_skip_ws(p);
        size_t klen = 0;
        char *key = jp_parse_raw_str(p, &klen);
        if (!key || p->err) {
            free(key);
            json_free(obj);
            return NULL;
        }
        jp_skip_ws(p);
        if (p->pos >= p->len || p->s[p->pos] != ':') {
            free(key);
            p->err = 1;
            json_free(obj);
            return NULL;
        }
        p->pos++;
        jp_skip_ws(p);
        JsonVal *v = jp_parse_val(p);
        if (!v || p->err) {
            free(key);
            json_free(v);
            json_free(obj);
            return NULL;
        }
        json_obj_set(obj, key, v);
        free(key);
        jp_skip_ws(p);
        if (p->pos < p->len && p->s[p->pos] == ',') {
            p->pos++;
            continue;
        }
        if (p->pos < p->len && p->s[p->pos] == '}') {
            p->pos++;
            return obj;
        }
        p->err = 1;
        json_free(obj);
        return NULL;
    }
    p->err = 1;
    json_free(obj);
    return NULL;
}

static JsonVal *jp_parse_num(JParser *p) {
    size_t start = p->pos;
    int is_float = 0;
    if (p->pos < p->len && p->s[p->pos] == '-') p->pos++;
    if (p->pos >= p->len || !isdigit((unsigned char)p->s[p->pos])) {
        p->err = 1;
        return NULL;
    }
    while (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) p->pos++;
    if (p->pos < p->len && p->s[p->pos] == '.') {
        is_float = 1;
        p->pos++;
        while (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) p->pos++;
    }
    if (p->pos < p->len && (p->s[p->pos] == 'e' || p->s[p->pos] == 'E')) {
        is_float = 1;
        p->pos++;
        if (p->pos < p->len && (p->s[p->pos] == '+' || p->s[p->pos] == '-')) p->pos++;
        while (p->pos < p->len && isdigit((unsigned char)p->s[p->pos])) p->pos++;
    }
    char *tmp = xstrdup_n(p->s + start, p->pos - start);
    JsonVal *v;
    if (!is_float) {
        char *endp = NULL;
        long long iv = strtoll(tmp, &endp, 10);
        if (endp && *endp == '\0') {
            v = json_new_int((int64_t)iv);
            free(tmp);
            return v;
        }
    }
    double d = strtod(tmp, NULL);
    free(tmp);
    return json_new_num(d);
}

static JsonVal *jp_parse_val(JParser *p) {
    jp_skip_ws(p);
    if (p->pos >= p->len) {
        p->err = 1;
        return NULL;
    }
    char c = p->s[p->pos];
    if (c == '{') return jp_parse_obj(p);
    if (c == '[') return jp_parse_arr(p);
    if (c == '"') {
        size_t slen = 0;
        char *str = jp_parse_raw_str(p, &slen);
        if (!str || p->err) {
            free(str);
            return NULL;
        }
        JsonVal *v = (JsonVal *)calloc(1, sizeof(JsonVal));
        v->type = J_STR;
        v->str_val = str;
        v->str_len = slen;
        return v;
    }
    if (c == 't' && p->pos + 4 <= p->len && memcmp(p->s + p->pos, "true", 4) == 0) {
        p->pos += 4;
        return json_new_bool(1);
    }
    if (c == 'f' && p->pos + 5 <= p->len && memcmp(p->s + p->pos, "false", 5) == 0) {
        p->pos += 5;
        return json_new_bool(0);
    }
    if (c == 'n' && p->pos + 4 <= p->len && memcmp(p->s + p->pos, "null", 4) == 0) {
        p->pos += 4;
        return json_new_null();
    }
    if (c == '-' || isdigit((unsigned char)c)) {
        return jp_parse_num(p);
    }
    p->err = 1;
    return NULL;
}

JsonVal *json_parse_n(const char *s, size_t len) {
    if (!s) return NULL;
    JParser p = { s, len, 0, 0 };
    JsonVal *v = jp_parse_val(&p);
    if (!v || p.err) {
        json_free(v);
        return NULL;
    }
    jp_skip_ws(&p);
    if (p.pos != p.len) {
        json_free(v);
        return NULL;
    }
    return v;
}

JsonVal *json_parse(const char *s) {
    if (!s) return NULL;
    return json_parse_n(s, strlen(s));
}

void json_write_str_escaped(StrBuf *sb, const char *s, size_t len) {
    sb_append_char(sb, '"');
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
            case '"': sb_append(sb, "\\\""); break;
            case '\\': sb_append(sb, "\\\\"); break;
            case '\b': sb_append(sb, "\\b"); break;
            case '\f': sb_append(sb, "\\f"); break;
            case '\n': sb_append(sb, "\\n"); break;
            case '\r': sb_append(sb, "\\r"); break;
            case '\t': sb_append(sb, "\\t"); break;
            default:
                if (c < 0x20) {
                    sb_append_fmt(sb, "\\u%04x", (unsigned int)c);
                } else {
                    sb_append_char(sb, (char)c);
                }
                break;
        }
    }
    sb_append_char(sb, '"');
}

static int cmp_kv_ptr(const void *a, const void *b) {
    const JsonKV *ka = *(const JsonKV *const *)a;
    const JsonKV *kb = *(const JsonKV *const *)b;
    return strcmp(ka->key, kb->key);
}

static void json_write_val(StrBuf *sb, const JsonVal *v, int canonical) {
    if (!v) {
        sb_append(sb, "null");
        return;
    }
    switch (v->type) {
        case J_NULL:
            sb_append(sb, "null");
            break;
        case J_BOOL:
            sb_append(sb, v->bool_val ? "true" : "false");
            break;
        case J_NUM:
            if (v->is_int) {
                sb_append_fmt(sb, "%lld", (long long)v->int_val);
            } else {
                sb_append_fmt(sb, "%.15g", v->num_val);
            }
            break;
        case J_STR:
            json_write_str_escaped(sb, v->str_val, v->str_len);
            break;
        case J_ARR:
            sb_append_char(sb, '[');
            for (size_t i = 0; i < v->arr_len; i++) {
                if (i > 0) sb_append_char(sb, ',');
                json_write_val(sb, v->arr_items[i], canonical);
            }
            sb_append_char(sb, ']');
            break;
        case J_OBJ:
            sb_append_char(sb, '{');
            if (canonical && v->obj_len > 1) {
                const JsonKV **ptrs = (const JsonKV **)malloc(v->obj_len * sizeof(JsonKV *));
                for (size_t i = 0; i < v->obj_len; i++) ptrs[i] = &v->obj_items[i];
                qsort(ptrs, v->obj_len, sizeof(JsonKV *), cmp_kv_ptr);
                for (size_t i = 0; i < v->obj_len; i++) {
                    if (i > 0) sb_append_char(sb, ',');
                    json_write_str_escaped(sb, ptrs[i]->key, strlen(ptrs[i]->key));
                    sb_append_char(sb, ':');
                    json_write_val(sb, ptrs[i]->val, canonical);
                }
                free(ptrs);
            } else {
                for (size_t i = 0; i < v->obj_len; i++) {
                    if (i > 0) sb_append_char(sb, ',');
                    json_write_str_escaped(sb, v->obj_items[i].key, strlen(v->obj_items[i].key));
                    sb_append_char(sb, ':');
                    json_write_val(sb, v->obj_items[i].val, canonical);
                }
            }
            sb_append_char(sb, '}');
            break;
    }
}

char *json_stringify(const JsonVal *v, int canonical) {
    StrBuf sb;
    sb_init(&sb);
    json_write_val(&sb, v, canonical);
    return sb_take(&sb);
}
