#ifndef DVCR_JSON_H
#define DVCR_JSON_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

void sb_init(StrBuf *sb);
void sb_free(StrBuf *sb);
void sb_reserve(StrBuf *sb, size_t extra);
void sb_append_mem(StrBuf *sb, const char *s, size_t n);
void sb_append(StrBuf *sb, const char *s);
void sb_append_char(StrBuf *sb, char c);
void sb_append_fmt(StrBuf *sb, const char *fmt, ...);
char *sb_take(StrBuf *sb);

typedef enum {
    J_NULL = 0,
    J_BOOL,
    J_NUM,
    J_STR,
    J_ARR,
    J_OBJ
} JsonType;

typedef struct JsonVal JsonVal;

typedef struct {
    char *key;
    JsonVal *val;
} JsonKV;

struct JsonVal {
    JsonType type;
    int bool_val;
    double num_val;
    int is_int;
    int64_t int_val;
    char *str_val;
    size_t str_len;
    JsonVal **arr_items;
    size_t arr_len;
    size_t arr_cap;
    JsonKV *obj_items;
    size_t obj_len;
    size_t obj_cap;
};

JsonVal *json_new_null(void);
JsonVal *json_new_bool(int b);
JsonVal *json_new_num(double d);
JsonVal *json_new_int(int64_t n);
JsonVal *json_new_str_n(const char *s, size_t len);
JsonVal *json_new_str(const char *s);
JsonVal *json_new_arr(void);
JsonVal *json_new_obj(void);
void json_arr_push(JsonVal *arr, JsonVal *item);
void json_obj_set(JsonVal *obj, const char *key, JsonVal *val);
JsonVal *json_obj_get(const JsonVal *obj, const char *key);
const char *json_obj_get_str(const JsonVal *obj, const char *key);
JsonVal *json_clone(const JsonVal *v);
void json_free(JsonVal *v);

JsonVal *json_parse(const char *s);
JsonVal *json_parse_n(const char *s, size_t len);
void json_write_str_escaped(StrBuf *sb, const char *s, size_t len);
char *json_stringify(const JsonVal *v, int canonical);
void json_append_utf8(StrBuf *sb, uint32_t cp);

#endif /* DVCR_JSON_H */
