#define _POSIX_C_SOURCE 200809L

#include "../include/dvcr.h"
#include "dvcr_json.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

/* ======================== Utilities ======================== */

static const char *dvcr_strcasestr(const char *hay, const char *needle) {
    if (!hay || !needle || !*needle) return hay;
    size_t nlen = strlen(needle);
    for (const char *p = hay; *p; p++) {
        if (strncasecmp(p, needle, nlen) == 0) return p;
    }
    return NULL;
}

static int64_t now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (int64_t)tv.tv_sec * 1000LL + (int64_t)(tv.tv_usec / 1000);
}

static char *read_entire_file(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    if (sz < 0) { fclose(f); return NULL; }
    fseek(f, 0, SEEK_SET);
    char *buf = (char *)malloc((size_t)sz + 1);
    size_t n = fread(buf, 1, (size_t)sz, f);
    buf[n] = '\0';
    fclose(f);
    if (out_len) *out_len = n;
    return buf;
}

static char *trim_ws(char *s) {
    while (*s && (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n')) s++;
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' || s[n - 1] == '\r' || s[n - 1] == '\n')) {
        s[--n] = '\0';
    }
    return s;
}

static char *unquote_toml(const char *s) {
    size_t n = strlen(s);
    if (n >= 2 && ((s[0] == '"' && s[n - 1] == '"') || (s[0] == '\'' && s[n - 1] == '\''))) {
        StrBuf sb; sb_init(&sb);
        for (size_t i = 1; i + 1 < n; i++) {
            if (s[0] == '"' && s[i] == '\\' && i + 2 < n) {
                i++;
                if (s[i] == 'n') sb_append_char(&sb, '\n');
                else if (s[i] == 't') sb_append_char(&sb, '\t');
                else if (s[i] == '"') sb_append_char(&sb, '"');
                else if (s[i] == '\\') sb_append_char(&sb, '\\');
                else sb_append_char(&sb, s[i]);
            } else {
                sb_append_char(&sb, s[i]);
            }
        }
        return sb_take(&sb);
    }
    return strdup(s);
}

static void parse_toml_string_array(const char *val, char ***out_arr, size_t *out_len) {
    *out_arr = NULL;
    *out_len = 0;
    const char *p = strchr(val, '[');
    if (!p) return;
    p++;
    size_t cap = 4;
    char **arr = (char **)malloc(cap * sizeof(char *));
    size_t len = 0;
    while (*p && *p != ']') {
        while (*p && (*p == ' ' || *p == ',' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
        if (*p == '"' || *p == '\'') {
            char q = *p++;
            const char *start = p;
            while (*p && *p != q) {
                if (*p == '\\' && *(p + 1)) p++;
                p++;
            }
            size_t slen = (size_t)(p - start);
            if (*p == q) p++;
            if (len == cap) {
                cap *= 2;
                arr = (char **)realloc(arr, cap * sizeof(char *));
            }
            char *item = (char *)malloc(slen + 1);
            memcpy(item, start, slen);
            item[slen] = '\0';
            arr[len++] = item;
        } else {
            break;
        }
    }
    *out_arr = arr;
    *out_len = len;
}

static char *gen_tx_id(void) {
    static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    static uint64_t seq = 0;
    pthread_mutex_lock(&mu);
    uint64_t id = ++seq;
    pthread_mutex_unlock(&mu);
    char buf[64];
    snprintf(buf, sizeof(buf), "tx-c-%lld-%llu", (long long)now_ms(), (unsigned long long)id);
    return strdup(buf);
}

/* ======================== .cproc Loader ======================== */

typedef struct {
    char *name;
    char *description;
    char *effect;      /* "read" | "write" */
    char *transport;   /* "http" | "mcp" */
    char *endpoint;
    char *mcp_tool;
    char *parameters_json;
} CprocTool;

typedef struct {
    char *slot;
    int required;
    int min_len;
    int max_len;
} SlotConstraint;

typedef struct {
    char *name;
    char *system_prompt;
    char *default_template;
    char **allowed_templates;
    size_t allowed_len;
    char *dlp_policy_json;
    CprocTool *tools;
    size_t tools_len;
    SlotConstraint *constraints;
    size_t constraints_len;
} CprocSpec;

/* Parse inline TOML table like { id = "string(Kayıt ID)", status = "string(Yeni durum)" }
 * into JSON Schema properties object */
static void parse_params_inline_table(const char *val, JsonVal *schema_obj) {
    const char *p = strchr(val, '{');
    if (!p) return;
    p++;
    JsonVal *props = json_obj_get(schema_obj, "properties");
    if (!props || props->type != J_OBJ) {
        props = json_new_obj();
        json_obj_set(schema_obj, "properties", props);
    }
    while (*p && *p != '}') {
        while (*p && (*p == ' ' || *p == ',' || *p == '\t')) p++;
        if (*p == '}' || !*p) break;
        const char *ks = p;
        while (*p && *p != '=' && *p != ' ' && *p != '}') p++;
        size_t klen = (size_t)(p - ks);
        char kbuf[128];
        if (klen >= sizeof(kbuf)) klen = sizeof(kbuf) - 1;
        memcpy(kbuf, ks, klen);
        kbuf[klen] = '\0';
        while (*p && *p != '=') p++;
        if (*p != '=') break;
        p++;
        while (*p && (*p == ' ' || *p == '\t')) p++;
        char vbuf[256] = "string";
        if (*p == '"' || *p == '\'') {
            char q = *p++;
            const char *vs = p;
            while (*p && *p != q) p++;
            size_t vlen = (size_t)(p - vs);
            if (vlen >= sizeof(vbuf)) vlen = sizeof(vbuf) - 1;
            memcpy(vbuf, vs, vlen);
            vbuf[vlen] = '\0';
            if (*p == q) p++;
        }
        JsonVal *ps = json_new_obj();
        const char *tp = "string";
        if (strncmp(vbuf, "integer", 7) == 0 || strncmp(vbuf, "int", 3) == 0) tp = "integer";
        else if (strncmp(vbuf, "number", 6) == 0) tp = "number";
        else if (strncmp(vbuf, "boolean", 7) == 0 || strncmp(vbuf, "bool", 4) == 0) tp = "boolean";
        else if (strncmp(vbuf, "array", 5) == 0) tp = "array";
        json_obj_set(ps, "type", json_new_str(tp));
        json_obj_set(props, kbuf, ps);
    }
}

static void merge_tool_params_or_required(CprocTool *tl, const char *key, const char *val) {
    JsonVal *schema = json_parse(tl->parameters_json ? tl->parameters_json : "{\"type\":\"object\"}");
    if (!schema || schema->type != J_OBJ) {
        json_free(schema);
        schema = json_new_obj();
        json_obj_set(schema, "type", json_new_str("object"));
    }
    if (strcmp(key, "params") == 0) {
        parse_params_inline_table(val, schema);
    } else if (strcmp(key, "required") == 0) {
        char **req_arr = NULL;
        size_t req_len = 0;
        parse_toml_string_array(val, &req_arr, &req_len);
        JsonVal *ra = json_new_arr();
        for (size_t i = 0; i < req_len; i++) {
            json_arr_push(ra, json_new_str(req_arr[i]));
            free(req_arr[i]);
        }
        free(req_arr);
        json_obj_set(schema, "required", ra);
    }
    free(tl->parameters_json);
    tl->parameters_json = json_stringify(schema, 0);
    json_free(schema);
}

static CprocSpec *parse_cproc_file(const char *path, const char *fallback_name) {
    size_t flen = 0;
    char *content = read_entire_file(path, &flen);
    if (!content) return NULL;

    CprocSpec *spec = (CprocSpec *)calloc(1, sizeof(CprocSpec));
    spec->name = strdup(fallback_name);
    spec->system_prompt = strdup("You are a structured A-HTML assistant. Output valid JSON with template and slots.");

    char section[128] = "";
    int in_multiline = 0;
    char multiline_key[64] = "";
    StrBuf ml_buf;
    sb_init(&ml_buf);

    char *p = content;
    while (*p) {
        char *eol = strchr(p, '\n');
        size_t llen = eol ? (size_t)(eol - p) : strlen(p);
        char *line = (char *)malloc(llen + 1);
        memcpy(line, p, llen);
        line[llen] = '\0';
        p = eol ? eol + 1 : p + llen;

        if (in_multiline) {
            char *end3 = strstr(line, "\"\"\"");
            if (end3) {
                sb_append_mem(&ml_buf, line, (size_t)(end3 - line));
                in_multiline = 0;
                if (strcmp(multiline_key, "system_prompt") == 0 || strcmp(multiline_key, "system") == 0) {
                    free(spec->system_prompt);
                    spec->system_prompt = strdup(ml_buf.data ? ml_buf.data : "");
                } else if (strcmp(section, "tool") == 0 && spec->tools_len > 0 && strcmp(multiline_key, "parameters") == 0) {
                    free(spec->tools[spec->tools_len - 1].parameters_json);
                    spec->tools[spec->tools_len - 1].parameters_json = strdup(ml_buf.data ? ml_buf.data : "{}");
                }
                ml_buf.len = 0;
            } else {
                sb_append(&ml_buf, line);
                sb_append_char(&ml_buf, '\n');
            }
            free(line);
            continue;
        }

        char *t = trim_ws(line);
        if (t[0] == '\0' || t[0] == '#') {
            free(line);
            continue;
        }

        if (strncmp(t, "[[", 2) == 0) {
            char *cl = strstr(t + 2, "]]");
            if (cl) {
                *cl = '\0';
                char *sec = trim_ws(t + 2);
                snprintf(section, sizeof(section), "%s", sec);
                if (strcmp(sec, "tool") == 0 || strcmp(sec, "tools") == 0) {
                    snprintf(section, sizeof(section), "tool");
                    spec->tools = (CprocTool *)realloc(spec->tools, (spec->tools_len + 1) * sizeof(CprocTool));
                    CprocTool *tl = &spec->tools[spec->tools_len++];
                    memset(tl, 0, sizeof(*tl));
                    tl->effect = strdup("read");
                    tl->transport = strdup("http");
                    tl->parameters_json = strdup("{\"type\":\"object\"}");
                }
            }
            free(line);
            continue;
        }
        if (t[0] == '[') {
            char *cl = strchr(t + 1, ']');
            if (cl) {
                *cl = '\0';
                char *sec = trim_ws(t + 1);
                snprintf(section, sizeof(section), "%s", sec);
                if (strncmp(sec, "verify.slots.", 13) == 0) {
                    spec->constraints = (SlotConstraint *)realloc(spec->constraints, (spec->constraints_len + 1) * sizeof(SlotConstraint));
                    SlotConstraint *sc = &spec->constraints[spec->constraints_len++];
                    memset(sc, 0, sizeof(*sc));
                    sc->slot = strdup(sec + 13);
                    sc->min_len = -1;
                    sc->max_len = -1;
                }
            }
            free(line);
            continue;
        }

        char *eq = strchr(t, '=');
        if (!eq) { free(line); continue; }
        *eq = '\0';
        char *key = trim_ws(t);
        char *val = trim_ws(eq + 1);

        if (strncmp(val, "\"\"\"", 3) == 0) {
            char *rest = val + 3;
            char *end3 = strstr(rest, "\"\"\"");
            if (end3) {
                *end3 = '\0';
                if (strcmp(key, "system_prompt") == 0 || strcmp(key, "system") == 0) {
                    free(spec->system_prompt);
                    spec->system_prompt = strdup(rest);
                } else if (strcmp(section, "tool") == 0 && spec->tools_len > 0 && strcmp(key, "parameters") == 0) {
                    free(spec->tools[spec->tools_len - 1].parameters_json);
                    spec->tools[spec->tools_len - 1].parameters_json = strdup(rest);
                }
            } else {
                in_multiline = 1;
                snprintf(multiline_key, sizeof(multiline_key), "%s", key);
                ml_buf.len = 0;
                if (rest[0]) { sb_append(&ml_buf, rest); sb_append_char(&ml_buf, '\n'); }
            }
            free(line);
            continue;
        }

        /* Strip inline comments outside quotes */
        int inq = 0;
        for (size_t i = 0; val[i]; i++) {
            if (val[i] == '"' && (i == 0 || val[i - 1] != '\\')) inq = !inq;
            else if (!inq && val[i] == '#') { val[i] = '\0'; break; }
        }
        val = trim_ws(val);

        if (strcmp(section, "tool") == 0 && spec->tools_len > 0) {
            CprocTool *tl = &spec->tools[spec->tools_len - 1];
            if (strcmp(key, "name") == 0) { free(tl->name); tl->name = unquote_toml(val); }
            else if (strcmp(key, "description") == 0) { free(tl->description); tl->description = unquote_toml(val); }
            else if (strcmp(key, "effect") == 0) { free(tl->effect); tl->effect = unquote_toml(val); }
            else if (strcmp(key, "transport") == 0) { free(tl->transport); tl->transport = unquote_toml(val); }
            else if (strcmp(key, "endpoint") == 0 || strcmp(key, "url") == 0) { free(tl->endpoint); tl->endpoint = unquote_toml(val); }
            else if (strcmp(key, "mcp_tool") == 0) { free(tl->mcp_tool); tl->mcp_tool = unquote_toml(val); }
            else if (strcmp(key, "params") == 0 || strcmp(key, "required") == 0) {
                merge_tool_params_or_required(tl, key, val);
            }
            else if (strcmp(key, "parameters") == 0 || strcmp(key, "parameters_json") == 0) {
                free(tl->parameters_json);
                tl->parameters_json = unquote_toml(val);
            }
        } else if (strcmp(section, "dlp") == 0) {
            JsonVal *pol = json_parse(spec->dlp_policy_json ? spec->dlp_policy_json : "{\"enabled\":true}");
            if (!pol) pol = json_new_obj();
            if (strcmp(key, "enabled") == 0) {
                json_obj_set(pol, "enabled", json_new_bool(strcmp(val, "true") == 0));
            } else if (strcmp(key, "rules") == 0) {
                char **r_arr = NULL;
                size_t r_len = 0;
                parse_toml_string_array(val, &r_arr, &r_len);
                JsonVal *ra = json_new_arr();
                for (size_t i = 0; i < r_len; i++) { json_arr_push(ra, json_new_str(r_arr[i])); free(r_arr[i]); }
                free(r_arr);
                json_obj_set(pol, "rules", ra);
            }
            free(spec->dlp_policy_json);
            spec->dlp_policy_json = json_stringify(pol, 0);
            json_free(pol);
        } else if (strncmp(section, "verify.slots.", 13) == 0 && spec->constraints_len > 0) {
            SlotConstraint *sc = &spec->constraints[spec->constraints_len - 1];
            if (strcmp(key, "required") == 0) sc->required = (strcmp(val, "true") == 0);
            else if (strcmp(key, "min_length") == 0 || strcmp(key, "minLength") == 0) sc->min_len = atoi(val);
            else if (strcmp(key, "max_length") == 0 || strcmp(key, "maxLength") == 0) sc->max_len = atoi(val);
        } else {
            if (strcmp(key, "name") == 0 && (section[0] == '\0' || strcmp(section, "cproc") == 0 || strcmp(section, "procedure") == 0)) {
                free(spec->name);
                spec->name = unquote_toml(val);
            } else if (strcmp(key, "system_prompt") == 0 || strcmp(key, "system") == 0) {
                free(spec->system_prompt);
                spec->system_prompt = unquote_toml(val);
            } else if (strcmp(key, "default_template") == 0 || strcmp(key, "template") == 0) {
                free(spec->default_template);
                spec->default_template = unquote_toml(val);
            } else if (strcmp(key, "allowed_templates") == 0 || strcmp(key, "templates") == 0) {
                for (size_t i = 0; i < spec->allowed_len; i++) free(spec->allowed_templates[i]);
                free(spec->allowed_templates);
                parse_toml_string_array(val, &spec->allowed_templates, &spec->allowed_len);
            }
        }
        free(line);
    }

    sb_free(&ml_buf);
    free(content);
    return spec;
}

static void free_cproc(CprocSpec *s) {
    if (!s) return;
    free(s->name);
    free(s->system_prompt);
    free(s->default_template);
    free(s->dlp_policy_json);
    for (size_t i = 0; i < s->allowed_len; i++) free(s->allowed_templates[i]);
    free(s->allowed_templates);
    for (size_t i = 0; i < s->tools_len; i++) {
        free(s->tools[i].name);
        free(s->tools[i].description);
        free(s->tools[i].effect);
        free(s->tools[i].transport);
        free(s->tools[i].endpoint);
        free(s->tools[i].mcp_tool);
        free(s->tools[i].parameters_json);
    }
    free(s->tools);
    for (size_t i = 0; i < s->constraints_len; i++) free(s->constraints[i].slot);
    free(s->constraints);
    free(s);
}

/* ======================== Global Gateway State ======================== */

typedef struct PendingApproval {
    char *tx_id;
    char *call_id;
    char *tool;
    char *args_json;
    char *actor;
    int64_t expires_at;
    int resolved;
    int approved;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    struct PendingApproval *next;
} PendingApproval;

typedef struct SessionTurn {
    char *user_msg;
    char *assistant_msg;
    struct SessionTurn *next;
} SessionTurn;

typedef struct SessionEntry {
    char *session_id;
    SessionTurn *head;
    SessionTurn *tail;
    struct SessionEntry *next;
} SessionEntry;

typedef struct {
    char host[64];
    int port;
    char llm_base_url[512];
    char llm_model[256];
    char llm_api_key[256];
    char cprocs_dir[512];
    char public_dir[512];
    char docs_dir[512];
    char approval_secret[256];
    char auth_mode[32];
    char oidc_jwks_url[512];
    char oidc_jwks_path[512];
    char oidc_issuer[256];
    char oidc_audience[256];

    pthread_mutex_t approvals_mu;
    PendingApproval *approvals;

    pthread_mutex_t sessions_mu;
    SessionEntry *sessions;

    pthread_mutex_t jwks_mu;
    char *cached_jwks;
    int64_t cached_jwks_at;
} GatewayCfg;

static GatewayCfg G;

static CprocSpec *load_cproc_by_name(const char *name) {
    if (!name || !name[0] || strstr(name, "..") || strchr(name, '/')) return NULL;
    char path[1024];
    snprintf(path, sizeof(path), "%s/%s.cproc", G.cprocs_dir, name);
    CprocSpec *s = parse_cproc_file(path, name);
    if (s) return s;

    /* Scan directory for matching internal name */
    DIR *d = opendir(G.cprocs_dir);
    if (!d) return NULL;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        size_t n = strlen(de->d_name);
        if (n > 6 && strcmp(de->d_name + n - 6, ".cproc") == 0) {
            snprintf(path, sizeof(path), "%s/%s", G.cprocs_dir, de->d_name);
            char base[256];
            size_t bl = n - 6 < sizeof(base) - 1 ? n - 6 : sizeof(base) - 1;
            memcpy(base, de->d_name, bl);
            base[bl] = '\0';
            CprocSpec *cand = parse_cproc_file(path, base);
            if (cand) {
                if (strcmp(cand->name, name) == 0 || strcmp(base, name) == 0) {
                    closedir(d);
                    return cand;
                }
                free_cproc(cand);
            }
        }
    }
    closedir(d);
    return NULL;
}

/* ======================== Minimal HTTP/1.1 Client ======================== */

static int parse_http_url(const char *url, char *host, size_t hcap, int *port, char *path, size_t pcap) {
    const char *p = url;
    if (strncmp(p, "http://", 7) == 0) p += 7;
    else return 0;
    const char *slash = strchr(p, '/');
    const char *host_end = slash ? slash : p + strlen(p);
    const char *colon = memchr(p, ':', (size_t)(host_end - p));
    if (colon) {
        size_t hl = (size_t)(colon - p);
        if (hl >= hcap) hl = hcap - 1;
        memcpy(host, p, hl);
        host[hl] = '\0';
        *port = atoi(colon + 1);
    } else {
        size_t hl = (size_t)(host_end - p);
        if (hl >= hcap) hl = hcap - 1;
        memcpy(host, p, hl);
        host[hl] = '\0';
        *port = 80;
    }
    snprintf(path, pcap, "%s", slash ? slash : "/");
    return 1;
}

static int tcp_connect(const char *host, int port) {
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    char pstr[16];
    snprintf(pstr, sizeof(pstr), "%d", port);
    if (getaddrinfo(host, pstr, &hints, &res) != 0 || !res) return -1;
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) { freeaddrinfo(res); return -1; }
    struct timeval tv = { 15, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, res->ai_addr, res->ai_addrlen) < 0) {
        close(fd);
        freeaddrinfo(res);
        return -1;
    }
    freeaddrinfo(res);
    return fd;
}

static int send_all(int fd, const char *buf, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, buf + sent, len - sent, 0);
        if (n <= 0) return -1;
        sent += (size_t)n;
    }
    return 0;
}

static char *decode_chunked_body(const char *raw, size_t len, size_t *out_len) {
    StrBuf sb; sb_init(&sb);
    size_t pos = 0;
    while (pos < len) {
        const char *crlf = strstr(raw + pos, "\r\n");
        if (!crlf) break;
        size_t chunk_sz = (size_t)strtoul(raw + pos, NULL, 16);
        pos = (size_t)(crlf - raw) + 2;
        if (chunk_sz == 0) break;
        if (pos + chunk_sz > len) chunk_sz = len - pos;
        sb_append_mem(&sb, raw + pos, chunk_sz);
        pos += chunk_sz;
        if (pos + 2 <= len && raw[pos] == '\r' && raw[pos + 1] == '\n') pos += 2;
    }
    if (out_len) *out_len = sb.len;
    return sb_take(&sb);
}

typedef struct {
    int status;
    char *body;
    size_t body_len;
} HttpResp;

static HttpResp http_request(const char *method, const char *url, const char *extra_headers, const char *body) {
    HttpResp r = { 0, NULL, 0 };
    char host[256], path[1024];
    int port = 80;
    if (!parse_http_url(url, host, sizeof(host), &port, path, sizeof(path))) return r;
    int fd = tcp_connect(host, port);
    if (fd < 0) return r;

    size_t blen = body ? strlen(body) : 0;
    StrBuf req; sb_init(&req);
    sb_append_fmt(&req, "%s %s HTTP/1.1\r\nHost: %s:%d\r\nConnection: close\r\n", method, path, host, port);
    if (extra_headers && extra_headers[0]) sb_append(&req, extra_headers);
    if (body) sb_append_fmt(&req, "Content-Length: %zu\r\n", blen);
    sb_append(&req, "\r\n");
    if (body && blen > 0) sb_append_mem(&req, body, blen);

    if (send_all(fd, req.data, req.len) < 0) {
        sb_free(&req);
        close(fd);
        return r;
    }
    sb_free(&req);

    StrBuf raw; sb_init(&raw);
    char buf[4096];
    ssize_t n;
    while ((n = recv(fd, buf, sizeof(buf), 0)) > 0) {
        sb_append_mem(&raw, buf, (size_t)n);
    }
    close(fd);

    char *hdr_end = strstr(raw.data, "\r\n\r\n");
    if (!hdr_end) {
        sb_free(&raw);
        return r;
    }
    *hdr_end = '\0';
    char *sp = strchr(raw.data, ' ');
    if (sp) r.status = atoi(sp + 1);
    int chunked = (dvcr_strcasestr(raw.data, "transfer-encoding: chunked") != NULL);
    const char *body_start = hdr_end + 4;
    size_t rem = raw.len - (size_t)(body_start - raw.data);
    if (chunked) {
        r.body = decode_chunked_body(body_start, rem, &r.body_len);
    } else {
        r.body = (char *)malloc(rem + 1);
        memcpy(r.body, body_start, rem);
        r.body[rem] = '\0';
        r.body_len = rem;
    }
    sb_free(&raw);
    return r;
}

static char *fetch_jwks(void) {
    if (G.oidc_jwks_path[0]) {
        return read_entire_file(G.oidc_jwks_path, NULL);
    }
    pthread_mutex_lock(&G.jwks_mu);
    int64_t t = now_ms();
    if (G.cached_jwks && t - G.cached_jwks_at < 5000) {
        char *copy = strdup(G.cached_jwks);
        pthread_mutex_unlock(&G.jwks_mu);
        return copy;
    }
    pthread_mutex_unlock(&G.jwks_mu);

    HttpResp r = http_request("GET", G.oidc_jwks_url, "Accept: application/json\r\n", NULL);
    if (r.status != 200 || !r.body) {
        free(r.body);
        return NULL;
    }
    pthread_mutex_lock(&G.jwks_mu);
    free(G.cached_jwks);
    G.cached_jwks = strdup(r.body);
    G.cached_jwks_at = now_ms();
    pthread_mutex_unlock(&G.jwks_mu);
    return r.body;
}

/* ======================== SSE Helpers & Auth ======================== */

static void sse_send(int fd, const char *event, const char *json_data) {
    StrBuf sb; sb_init(&sb);
    sb_append_fmt(&sb, "event: %s\ndata: %s\n\n", event, json_data);
    send_all(fd, sb.data, sb.len);
    sb_free(&sb);
}

static void http_send_response(int fd, int status, const char *status_text, const char *ctype, const char *body, size_t blen) {
    StrBuf sb; sb_init(&sb);
    sb_append_fmt(&sb,
        "HTTP/1.1 %d %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %zu\r\n"
        "Connection: close\r\n\r\n",
        status, status_text, ctype, blen);
    if (body && blen > 0) sb_append_mem(&sb, body, blen);
    send_all(fd, sb.data, sb.len);
    sb_free(&sb);
}

static void http_send_json(int fd, int status, const char *status_text, const char *json) {
    http_send_response(fd, status, status_text, "application/json; charset=utf-8", json, strlen(json));
}

typedef struct {
    char *key;
    char *val;
} Header;

typedef struct {
    char method[16];
    char path[1024];
    Header *headers;
    size_t headers_len;
    char *body;
    size_t body_len;
} HttpReq;

static const char *req_header(const HttpReq *r, const char *name) {
    for (size_t i = 0; i < r->headers_len; i++) {
        if (strcasecmp(r->headers[i].key, name) == 0) return r->headers[i].val;
    }
    return NULL;
}

static void free_http_req(HttpReq *r) {
    for (size_t i = 0; i < r->headers_len; i++) {
        free(r->headers[i].key);
        free(r->headers[i].val);
    }
    free(r->headers);
    free(r->body);
}

static int read_http_request(int fd, HttpReq *req) {
    memset(req, 0, sizeof(*req));
    StrBuf raw; sb_init(&raw);
    char buf[4096];
    char *hdr_end = NULL;
    while (!hdr_end) {
        ssize_t n = recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) { sb_free(&raw); return 0; }
        sb_append_mem(&raw, buf, (size_t)n);
        hdr_end = strstr(raw.data, "\r\n\r\n");
        if (raw.len > 1024 * 1024) { sb_free(&raw); return 0; }
    }
    size_t hdr_len = (size_t)(hdr_end - raw.data);
    char *hdrs = (char *)malloc(hdr_len + 1);
    memcpy(hdrs, raw.data, hdr_len);
    hdrs[hdr_len] = '\0';

    char *line = hdrs;
    char *eol = strstr(line, "\r\n");
    if (eol) *eol = '\0';
    char *sp1 = strchr(line, ' ');
    if (!sp1) { free(hdrs); sb_free(&raw); return 0; }
    *sp1 = '\0';
    snprintf(req->method, sizeof(req->method), "%s", line);
    char *pstart = sp1 + 1;
    char *sp2 = strchr(pstart, ' ');
    if (sp2) *sp2 = '\0';
    char *qmark = strchr(pstart, '?');
    if (qmark) *qmark = '\0';
    snprintf(req->path, sizeof(req->path), "%s", pstart);

    size_t content_length = 0;
    if (eol) {
        char *cur = eol + 2;
        while (*cur) {
            char *next = strstr(cur, "\r\n");
            if (next) *next = '\0';
            char *colon = strchr(cur, ':');
            if (colon) {
                *colon = '\0';
                char *hk = trim_ws(cur);
                char *hv = trim_ws(colon + 1);
                req->headers = (Header *)realloc(req->headers, (req->headers_len + 1) * sizeof(Header));
                req->headers[req->headers_len].key = strdup(hk);
                req->headers[req->headers_len].val = strdup(hv);
                req->headers_len++;
                if (strcasecmp(hk, "content-length") == 0) content_length = (size_t)strtoul(hv, NULL, 10);
            }
            if (!next) break;
            cur = next + 2;
        }
    }
    free(hdrs);

    size_t body_offset = hdr_len + 4;
    while (raw.len - body_offset < content_length) {
        ssize_t n = recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) break;
        sb_append_mem(&raw, buf, (size_t)n);
    }
    size_t avail = raw.len - body_offset;
    if (avail > content_length && content_length > 0) avail = content_length;
    req->body = (char *)malloc(avail + 1);
    if (avail > 0) memcpy(req->body, raw.data + body_offset, avail);
    req->body[avail] = '\0';
    req->body_len = avail;
    sb_free(&raw);
    return 1;
}

static int authenticate_request(const HttpReq *req, char **actor_out, char **err_out) {
    *actor_out = NULL;
    *err_out = NULL;
    if (strcmp(G.auth_mode, "oidc") == 0) {
        const char *auth = req_header(req, "Authorization");
        if (!auth || strncasecmp(auth, "Bearer ", 7) != 0) {
            *err_out = strdup("missing Bearer token");
            return 0;
        }
        const char *jwt = auth + 7;
        while (*jwt == ' ') jwt++;
        char *jwks = fetch_jwks();
        if (!jwks) {
            *err_out = strdup("unable to fetch JWKS");
            return 0;
        }
        int ok = dvcr_verify_rs256_jwt(
            jwt, jwks, G.oidc_issuer, G.oidc_audience,
            (int64_t)time(NULL), actor_out, err_out);
        free(jwks);
        return ok;
    }
    const char *u = req_header(req, "X-Forwarded-User");
    *actor_out = strdup((u && u[0]) ? u : "anonymous");
    return 1;
}

static int is_origin_allowed(const char *origin) {
    if (!origin || !origin[0]) return 1;
    char a1[128], a2[128];
    snprintf(a1, sizeof(a1), "http://127.0.0.1:%d", G.port);
    snprintf(a2, sizeof(a2), "http://localhost:%d", G.port);
    if (strcmp(origin, a1) == 0 || strcmp(origin, a2) == 0) return 1;
    const char *env = getenv("ALLOWED_ORIGINS");
    if (env && env[0]) {
        if (strstr(env, origin) != NULL) return 1;
    }
    return 0;
}

/* ======================== Session Memory (Commit-Only) ======================== */

static void append_session_history_to_messages(const char *sid, JsonVal *messages) {
    if (!sid || !sid[0]) return;
    pthread_mutex_lock(&G.sessions_mu);
    for (SessionEntry *e = G.sessions; e; e = e->next) {
        if (strcmp(e->session_id, sid) == 0) {
            for (SessionTurn *t = e->head; t; t = t->next) {
                JsonVal *um = json_new_obj();
                json_obj_set(um, "role", json_new_str("user"));
                json_obj_set(um, "content", json_new_str(t->user_msg));
                json_arr_push(messages, um);
                JsonVal *am = json_new_obj();
                json_obj_set(am, "role", json_new_str("assistant"));
                json_obj_set(am, "content", json_new_str(t->assistant_msg));
                json_arr_push(messages, am);
            }
            break;
        }
    }
    pthread_mutex_unlock(&G.sessions_mu);
}

static void commit_session_turn(const char *sid, const char *user_msg, const char *assistant_msg) {
    if (!sid || !sid[0]) return;
    pthread_mutex_lock(&G.sessions_mu);
    SessionEntry *found = NULL;
    for (SessionEntry *e = G.sessions; e; e = e->next) {
        if (strcmp(e->session_id, sid) == 0) { found = e; break; }
    }
    if (!found) {
        found = (SessionEntry *)calloc(1, sizeof(SessionEntry));
        found->session_id = strdup(sid);
        found->next = G.sessions;
        G.sessions = found;
    }
    SessionTurn *turn = (SessionTurn *)calloc(1, sizeof(SessionTurn));
    turn->user_msg = strdup(user_msg);
    turn->assistant_msg = strdup(assistant_msg);
    if (!found->head) found->head = found->tail = turn;
    else { found->tail->next = turn; found->tail = turn; }
    pthread_mutex_unlock(&G.sessions_mu);
}

/* ======================== Streaming LLM Call ======================== */

typedef struct {
    char *id;
    char *name;
    StrBuf args;
} AccToolCall;

typedef struct {
    int ok;
    int http_status;
    char *err;
    AccToolCall *tool_calls;
    size_t tc_len;
    char *final_template;
    JsonVal *final_slots;
    char *raw_content;
} LlmHopResult;

static void free_llm_hop(LlmHopResult *r) {
    free(r->err);
    for (size_t i = 0; i < r->tc_len; i++) {
        free(r->tool_calls[i].id);
        free(r->tool_calls[i].name);
        sb_free(&r->tool_calls[i].args);
    }
    free(r->tool_calls);
    free(r->final_template);
    json_free(r->final_slots);
    free(r->raw_content);
}

static void process_sse_data_line(
    const char *line,
    int client_fd,
    const char *tx_id,
    dvcr_slot_parser_t *parser,
    LlmHopResult *res,
    StrBuf *raw_content) {
    if (strncmp(line, "data:", 5) != 0) return;
    const char *p = line + 5;
    while (*p == ' ') p++;
    if (strcmp(p, "[DONE]") == 0 || !*p) return;

    JsonVal *ev = json_parse(p);
    if (!ev) return;
    JsonVal *choices = json_obj_get(ev, "choices");
    if (!choices || choices->type != J_ARR || choices->arr_len == 0) {
        json_free(ev);
        return;
    }
    JsonVal *c0 = choices->arr_items[0];
    JsonVal *delta = json_obj_get(c0, "delta");
    if (!delta || delta->type != J_OBJ) delta = json_obj_get(c0, "message");
    if (!delta || delta->type != J_OBJ) {
        json_free(ev);
        return;
    }

    JsonVal *tcs = json_obj_get(delta, "tool_calls");
    if (tcs && tcs->type == J_ARR) {
        for (size_t i = 0; i < tcs->arr_len; i++) {
            JsonVal *tc = tcs->arr_items[i];
            JsonVal *idx_v = json_obj_get(tc, "index");
            size_t idx = (idx_v && idx_v->type == J_NUM && idx_v->num_val >= 0) ? (size_t)idx_v->num_val : i;
            if (idx >= res->tc_len) {
                size_t old = res->tc_len;
                res->tc_len = idx + 1;
                res->tool_calls = (AccToolCall *)realloc(res->tool_calls, res->tc_len * sizeof(AccToolCall));
                for (size_t k = old; k < res->tc_len; k++) {
                    memset(&res->tool_calls[k], 0, sizeof(AccToolCall));
                    sb_init(&res->tool_calls[k].args);
                }
            }
            const char *id = json_obj_get_str(tc, "id");
            if (id && id[0]) { free(res->tool_calls[idx].id); res->tool_calls[idx].id = strdup(id); }
            JsonVal *fn = json_obj_get(tc, "function");
            if (fn && fn->type == J_OBJ) {
                const char *nm = json_obj_get_str(fn, "name");
                if (nm && nm[0]) { free(res->tool_calls[idx].name); res->tool_calls[idx].name = strdup(nm); }
                const char *ag = json_obj_get_str(fn, "arguments");
                if (ag) sb_append(&res->tool_calls[idx].args, ag);
            }
        }
    }

    const char *content = json_obj_get_str(delta, "content");
    if (content && content[0]) {
        sb_append(raw_content, content);
        char *ev_json = dvcr_slot_parser_push(parser, content, strlen(content));
        JsonVal *pevs = json_parse(ev_json);
        free(ev_json);
        if (pevs && pevs->type == J_ARR) {
            for (size_t i = 0; i < pevs->arr_len; i++) {
                JsonVal *pe = pevs->arr_items[i];
                const char *tp = json_obj_get_str(pe, "type");
                if (tp && strcmp(tp, "template") == 0) {
                    const char *tpl = json_obj_get_str(pe, "template");
                    JsonVal *out = json_new_obj();
                    json_obj_set(out, "txId", json_new_str(tx_id));
                    json_obj_set(out, "template", json_new_str(tpl ? tpl : ""));
                    char *s = json_stringify(out, 0);
                    sse_send(client_fd, "template-select", s);
                    free(s);
                    json_free(out);
                } else if (tp && strcmp(tp, "delta") == 0) {
                    JsonVal *out = json_new_obj();
                    json_obj_set(out, "tx_id", json_new_str(tx_id));
                    json_obj_set(out, "slot", json_new_str(json_obj_get_str(pe, "slot")));
                    json_obj_set(out, "chunk", json_new_str(json_obj_get_str(pe, "delta")));
                    char *s = json_stringify(out, 0);
                    sse_send(client_fd, "slot-delta", s);
                    free(s);
                    json_free(out);
                }
            }
        }
        json_free(pevs);
    }

    json_free(ev);
}

static LlmHopResult call_llm_streaming(
    int client_fd,
    const char *tx_id,
    const char *req_body,
    const char **allowed_tpls,
    size_t allowed_len) {
    LlmHopResult res;
    memset(&res, 0, sizeof(res));

    char url[1024];
    snprintf(url, sizeof(url), "%s/chat/completions", G.llm_base_url);
    char host[256], path[1024];
    int port = 80;
    if (!parse_http_url(url, host, sizeof(host), &port, path, sizeof(path))) {
        res.err = strdup("invalid LLM_BASE_URL");
        return res;
    }

    int fd = tcp_connect(host, port);
    if (fd < 0) {
        res.err = strdup("LLM connection failed");
        return res;
    }

    size_t blen = strlen(req_body);
    StrBuf req; sb_init(&req);
    sb_append_fmt(&req,
        "POST %s HTTP/1.1\r\n"
        "Host: %s:%d\r\n"
        "Content-Type: application/json\r\n"
        "Accept: text/event-stream, application/json\r\n"
        "Connection: close\r\n"
        "Content-Length: %zu\r\n",
        path, host, port, blen);
    if (G.llm_api_key[0]) {
        sb_append_fmt(&req, "Authorization: Bearer %s\r\n", G.llm_api_key);
    }
    sb_append(&req, "\r\n");
    sb_append_mem(&req, req_body, blen);

    if (send_all(fd, req.data, req.len) < 0) {
        sb_free(&req);
        close(fd);
        res.err = strdup("LLM send failed");
        return res;
    }
    sb_free(&req);

    /* Read headers */
    StrBuf hdr_buf; sb_init(&hdr_buf);
    char tmp[4096];
    char *hdr_end = NULL;
    while (!hdr_end) {
        ssize_t n = recv(fd, tmp, sizeof(tmp), 0);
        if (n <= 0) {
            sb_free(&hdr_buf);
            close(fd);
            res.err = strdup("LLM closed before headers");
            return res;
        }
        sb_append_mem(&hdr_buf, tmp, (size_t)n);
        hdr_end = strstr(hdr_buf.data, "\r\n\r\n");
    }
    size_t hdr_len = (size_t)(hdr_end - hdr_buf.data);
    *hdr_end = '\0';
    char *sp = strchr(hdr_buf.data, ' ');
    res.http_status = sp ? atoi(sp + 1) : 0;
    int is_chunked = (dvcr_strcasestr(hdr_buf.data, "transfer-encoding: chunked") != NULL);
    int is_sse = (dvcr_strcasestr(hdr_buf.data, "text/event-stream") != NULL);

    StrBuf body_in; sb_init(&body_in);
    size_t extra_off = hdr_len + 4;
    if (hdr_buf.len > extra_off) {
        sb_append_mem(&body_in, hdr_buf.data + extra_off, hdr_buf.len - extra_off);
    }
    sb_free(&hdr_buf);

    if (res.http_status != 200) {
        close(fd);
        sb_free(&body_in);
        char msg[64];
        snprintf(msg, sizeof(msg), "LLM HTTP error %d", res.http_status);
        res.err = strdup(msg);
        return res;
    }

    dvcr_slot_parser_t *parser = dvcr_slot_parser_new(allowed_tpls, allowed_len);
    StrBuf raw_content; sb_init(&raw_content);
    StrBuf line_buf; sb_init(&line_buf);

    if (!is_sse) {
        /* Read entire non-SSE JSON response */
        ssize_t n;
        while ((n = recv(fd, tmp, sizeof(tmp), 0)) > 0) sb_append_mem(&body_in, tmp, (size_t)n);
        close(fd);
        char *payload = is_chunked ? decode_chunked_body(body_in.data, body_in.len, NULL) : strdup(body_in.data);
        sb_free(&body_in);
        StrBuf fake; sb_init(&fake);
        sb_append(&fake, "data: ");
        sb_append(&fake, payload);
        process_sse_data_line(fake.data, client_fd, tx_id, parser, &res, &raw_content);
        sb_free(&fake);
        free(payload);
    } else {
        /* Stream SSE lines (handling chunked transfer framing live) */
        size_t chunk_rem = 0;
        int reading_chunk_size = is_chunked ? 1 : 0;
        int chunk_eof = 0;

        for (;;) {
            /* Consume bytes in body_in */
            if (!is_chunked) {
                sb_append_mem(&line_buf, body_in.data, body_in.len);
                body_in.len = 0;
                if (body_in.data) body_in.data[0] = '\0';
            } else {
                size_t pos = 0;
                while (pos < body_in.len && !chunk_eof) {
                    if (reading_chunk_size) {
                        const char *crlf = strstr(body_in.data + pos, "\r\n");
                        if (!crlf) break;
                        if (crlf == body_in.data + pos) { pos += 2; continue; }
                        chunk_rem = (size_t)strtoul(body_in.data + pos, NULL, 16);
                        pos = (size_t)(crlf - body_in.data) + 2;
                        if (chunk_rem == 0) { chunk_eof = 1; break; }
                        reading_chunk_size = 0;
                    } else {
                        size_t avail = body_in.len - pos;
                        size_t take = avail < chunk_rem ? avail : chunk_rem;
                        sb_append_mem(&line_buf, body_in.data + pos, take);
                        pos += take;
                        chunk_rem -= take;
                        if (chunk_rem == 0) reading_chunk_size = 1;
                    }
                }
                if (pos > 0) {
                    size_t left = body_in.len - pos;
                    memmove(body_in.data, body_in.data + pos, left);
                    body_in.len = left;
                    body_in.data[left] = '\0';
                }
            }

            /* Process complete lines in line_buf */
            char *nl;
            while ((nl = strchr(line_buf.data, '\n')) != NULL) {
                size_t llen = (size_t)(nl - line_buf.data);
                char *l = (char *)malloc(llen + 1);
                memcpy(l, line_buf.data, llen);
                l[llen] = '\0';
                if (llen > 0 && l[llen - 1] == '\r') l[llen - 1] = '\0';
                process_sse_data_line(l, client_fd, tx_id, parser, &res, &raw_content);
                free(l);
                size_t left = line_buf.len - (llen + 1);
                memmove(line_buf.data, nl + 1, left);
                line_buf.len = left;
                line_buf.data[left] = '\0';
            }

            if (chunk_eof) break;
            ssize_t n = recv(fd, tmp, sizeof(tmp), 0);
            if (n <= 0) break;
            sb_append_mem(&body_in, tmp, (size_t)n);
        }
        close(fd);
        if (line_buf.len > 0) {
            process_sse_data_line(line_buf.data, client_fd, tx_id, parser, &res, &raw_content);
        }
        sb_free(&body_in);
    }
    sb_free(&line_buf);

    if (res.tc_len > 0) {
        res.ok = 1;
    } else {
        char *fin_json = dvcr_slot_parser_finalize(parser);
        JsonVal *fin = json_parse(fin_json);
        free(fin_json);
        JsonVal *okv = json_obj_get(fin, "ok");
        if (okv && okv->type == J_BOOL && okv->bool_val) {
            res.ok = 1;
            const char *t = json_obj_get_str(fin, "template");
            res.final_template = strdup(t ? t : "");
            res.final_slots = json_clone(json_obj_get(fin, "slots"));
            res.raw_content = sb_take(&raw_content);
        } else {
            const char *rsn = json_obj_get_str(fin, "reason");
            res.err = strdup(rsn ? rsn : "slot parser finalize failed");
        }
        json_free(fin);
    }

    sb_free(&raw_content);
    dvcr_slot_parser_free(parser);
    return res;
}

/* ======================== Tool Execution (HTTP + MCP) ======================== */

static JsonVal *execute_tool_call(
    const CprocTool *tool,
    const char *args_json,
    const char *tx_id,
    const char *call_id,
    const char *actor,
    const char *approved_by,
    int *ok_out) {
    *ok_out = 0;
    StrBuf ik_in; sb_init(&ik_in);
    sb_append_fmt(&ik_in, "%s:%s", tx_id, call_id);
    char *idem_key = sb_take(&ik_in);

    HttpResp r;
    if (tool->transport && strcmp(tool->transport, "mcp") == 0) {
        JsonVal *rpc = json_new_obj();
        json_obj_set(rpc, "jsonrpc", json_new_str("2.0"));
        json_obj_set(rpc, "id", json_new_int(1));
        json_obj_set(rpc, "method", json_new_str("tools/call"));
        JsonVal *params = json_new_obj();
        json_obj_set(params, "name", json_new_str(tool->mcp_tool && tool->mcp_tool[0] ? tool->mcp_tool : tool->name));
        JsonVal *av = json_parse(args_json);
        json_obj_set(params, "arguments", av ? av : json_new_obj());
        JsonVal *meta = json_new_obj();
        json_obj_set(meta, "idempotencyKey", json_new_str(idem_key));
        json_obj_set(meta, "txId", json_new_str(tx_id));
        json_obj_set(meta, "actor", json_new_str(actor));
        json_obj_set(params, "_meta", meta);
        json_obj_set(rpc, "params", params);
        char *body = json_stringify(rpc, 0);
        json_free(rpc);

        StrBuf hdrs; sb_init(&hdrs);
        sb_append(&hdrs, "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n");
        sb_append_fmt(&hdrs, "X-Idempotency-Key: %s\r\nX-AHTML-Actor: %s\r\n", idem_key, actor);
        if (approved_by && approved_by[0]) sb_append_fmt(&hdrs, "X-AHTML-Approved-By: %s\r\n", approved_by);
        r = http_request("POST", tool->endpoint, hdrs.data, body);
        sb_free(&hdrs);
        free(body);
    } else {
        StrBuf hdrs; sb_init(&hdrs);
        sb_append(&hdrs, "Content-Type: application/json\r\nAccept: application/json\r\n");
        sb_append_fmt(&hdrs, "X-Idempotency-Key: %s\r\nX-DVCR-Tx-Id: %s\r\nX-AHTML-Actor: %s\r\n",
                      idem_key, tx_id, actor);
        if (approved_by && approved_by[0]) sb_append_fmt(&hdrs, "X-AHTML-Approved-By: %s\r\n", approved_by);
        r = http_request("POST", tool->endpoint, hdrs.data, args_json);
        sb_free(&hdrs);
    }
    free(idem_key);

    if (r.status >= 200 && r.status < 300 && r.body) {
        *ok_out = 1;
        JsonVal *parsed = json_parse(r.body);
        if (!parsed) parsed = json_new_str(r.body);
        free(r.body);
        return parsed;
    }
    JsonVal *err = json_new_obj();
    json_obj_set(err, "error", json_new_str(r.body ? r.body : "tool http error"));
    json_obj_set(err, "status", json_new_int(r.status));
    free(r.body);
    return err;
}

/* ======================== Request Handlers ======================== */

static void handle_approve(int fd, const HttpReq *req, const char *url_tx_id) {
    const char *origin = req_header(req, "Origin");
    if (!is_origin_allowed(origin)) {
        http_send_json(fd, 403, "Forbidden", "{\"error\":\"forbidden origin\"}");
        return;
    }

    char *actor = NULL, *auth_err = NULL;
    if (!authenticate_request(req, &actor, &auth_err)) {
        JsonVal *e = json_new_obj();
        json_obj_set(e, "error", json_new_str(auth_err ? auth_err : "unauthorized"));
        char *s = json_stringify(e, 0);
        http_send_json(fd, 401, "Unauthorized", s);
        free(s); json_free(e); free(auth_err);
        return;
    }

    JsonVal *body = json_parse(req->body ? req->body : "{}");
    if (!body || body->type != J_OBJ) {
        free(actor); json_free(body);
        http_send_json(fd, 400, "Bad Request", "{\"error\":\"invalid JSON\"}");
        return;
    }

    const char *tx_id = url_tx_id && url_tx_id[0] ? url_tx_id : json_obj_get_str(body, "tx_id");
    if (!tx_id) tx_id = json_obj_get_str(body, "txId");
    const char *call_id = json_obj_get_str(body, "call_id");
    if (!call_id) call_id = json_obj_get_str(body, "callId");
    const char *decision = json_obj_get_str(body, "decision");
    const char *token = json_obj_get_str(body, "approval_token");
    if (!token) token = json_obj_get_str(body, "approvalToken");
    if (!token) token = json_obj_get_str(body, "token");
    int approved = 0;
    if (decision) {
        approved = (strcmp(decision, "approve") == 0 || strcmp(decision, "approved") == 0);
    } else {
        JsonVal *av = json_obj_get(body, "approved");
        if (av && av->type == J_BOOL) approved = av->bool_val;
    }

    pthread_mutex_lock(&G.approvals_mu);
    PendingApproval *pa = NULL;
    for (PendingApproval *cur = G.approvals; cur; cur = cur->next) {
        if (tx_id && strcmp(cur->tx_id, tx_id) == 0 && (!call_id || strcmp(cur->call_id, call_id) == 0)) {
            pa = cur;
            break;
        }
    }
    if (!pa) {
        pthread_mutex_unlock(&G.approvals_mu);
        free(actor); json_free(body);
        http_send_json(fd, 404, "Not Found", "{\"error\":\"pending approval not found\"}");
        return;
    }

    if (approved) {
        if (strcmp(pa->actor, actor) != 0) {
            pthread_mutex_unlock(&G.approvals_mu);
            free(actor); json_free(body);
            http_send_json(fd, 403, "Forbidden", "{\"error\":\"actor mismatch\"}");
            return;
        }
        int valid = dvcr_verify_approval(
            G.approval_secret, token, pa->tx_id, pa->call_id,
            pa->tool, pa->args_json, actor, pa->expires_at, now_ms());
        if (!valid) {
            pthread_mutex_unlock(&G.approvals_mu);
            free(actor); json_free(body);
            http_send_json(fd, 403, "Forbidden", "{\"error\":\"invalid or expired approval token\"}");
            return;
        }
    }

    pthread_mutex_lock(&pa->mu);
    pa->resolved = 1;
    pa->approved = approved;
    pthread_cond_signal(&pa->cv);
    pthread_mutex_unlock(&pa->mu);
    pthread_mutex_unlock(&G.approvals_mu);

    free(actor);
    json_free(body);
    http_send_json(fd, 200, "OK", approved ? "{\"ok\":true,\"status\":\"approved\"}" : "{\"ok\":true,\"status\":\"denied\"}");
}

static void handle_cproc(int fd, const HttpReq *req, const char *cproc_name) {
    char *actor = NULL, *auth_err = NULL;
    if (!authenticate_request(req, &actor, &auth_err)) {
        JsonVal *e = json_new_obj();
        json_obj_set(e, "error", json_new_str(auth_err ? auth_err : "unauthorized"));
        char *s = json_stringify(e, 0);
        http_send_json(fd, 401, "Unauthorized", s);
        free(s); json_free(e); free(auth_err);
        return;
    }

    CprocSpec *spec = load_cproc_by_name(cproc_name);
    if (!spec) {
        free(actor);
        http_send_json(fd, 404, "Not Found", "{\"error\":\"cproc not found\"}");
        return;
    }

    JsonVal *body = json_parse(req->body && req->body[0] ? req->body : "{}");
    if (!body || body->type != J_OBJ) {
        free(actor); free_cproc(spec); json_free(body);
        http_send_json(fd, 400, "Bad Request", "{\"error\":\"invalid JSON body\"}");
        return;
    }

    /* DLP Redaction BEFORE LLM (handles inputs + intent + context) */
    const char *raw_intent = json_obj_get_str(body, "intent");
    if (!raw_intent) raw_intent = json_obj_get_str(body, "prompt");
    JsonVal *inputs_v = json_obj_get(body, "inputs");
    JsonVal *ctx_v = json_obj_get(body, "context");

    JsonVal *dlp_bundle = json_new_obj();
    if (raw_intent) json_obj_set(dlp_bundle, "intent", json_new_str(raw_intent));
    if (inputs_v) json_obj_set(dlp_bundle, "inputs", json_clone(inputs_v));
    if (ctx_v) json_obj_set(dlp_bundle, "context", json_clone(ctx_v));
    char *raw_bundle = json_stringify(dlp_bundle, 0);
    json_free(dlp_bundle);

    char *dlp_res_s = dvcr_redact_with_policy(raw_bundle, spec->dlp_policy_json);
    free(raw_bundle);
    JsonVal *dlp_res = json_parse(dlp_res_s);
    free(dlp_res_s);
    JsonVal *safe_bundle = dlp_res ? json_obj_get(dlp_res, "redacted") : NULL;
    int total_redactions = (dlp_res && json_obj_get(dlp_res, "total")) ? (int)json_obj_get(dlp_res, "total")->int_val : 0;

    char *safe_intent = NULL;
    if (safe_bundle) {
        const char *si = json_obj_get_str(safe_bundle, "intent");
        if (si) {
            safe_intent = strdup(si);
        } else {
            JsonVal *s_in = json_obj_get(safe_bundle, "inputs");
            safe_intent = s_in ? json_stringify(s_in, 0) : strdup("");
        }
    } else {
        safe_intent = strdup("");
    }
    char *safe_ctx_json = NULL;
    if (safe_bundle && json_obj_get(safe_bundle, "context")) {
        safe_ctx_json = json_stringify(json_obj_get(safe_bundle, "context"), 0);
    }
    json_free(dlp_res);

    const char *mem_mode = json_obj_get_str(body, "memory");
    const char *session_id = json_obj_get_str(body, "session_id");
    if (!session_id) session_id = json_obj_get_str(body, "sessionId");
    int use_session = (mem_mode && strcmp(mem_mode, "session") == 0 && session_id && session_id[0]);

    /* Allowed templates */
    const char **allowed_tpls = NULL;
    size_t allowed_len = 0;
    JsonVal *req_tpls = json_obj_get(body, "templates");
    if (req_tpls && req_tpls->type == J_ARR && req_tpls->arr_len > 0) {
        allowed_tpls = (const char **)malloc(req_tpls->arr_len * sizeof(char *));
        for (size_t i = 0; i < req_tpls->arr_len; i++) {
            if (req_tpls->arr_items[i]->type == J_STR) {
                allowed_tpls[allowed_len++] = req_tpls->arr_items[i]->str_val;
            }
        }
    } else if (spec->allowed_len > 0) {
        allowed_tpls = (const char **)malloc(spec->allowed_len * sizeof(char *));
        for (size_t i = 0; i < spec->allowed_len; i++) allowed_tpls[allowed_len++] = spec->allowed_templates[i];
    }

    const char *req_tx = json_obj_get_str(body, "tx_id");
    if (!req_tx) req_tx = json_obj_get_str(body, "txId");
    char *tx_id = (req_tx && req_tx[0]) ? strdup(req_tx) : gen_tx_id();

    /* Send SSE Headers */
    const char *sse_hdr =
        "HTTP/1.1 200 OK\r\n"
        "Content-Type: text/event-stream; charset=utf-8\r\n"
        "Cache-Control: no-cache\r\n"
        "Connection: close\r\n\r\n";
    send_all(fd, sse_hdr, strlen(sse_hdr));

    JsonVal *txs = json_new_obj();
    json_obj_set(txs, "txId", json_new_str(tx_id));
    json_obj_set(txs, "cproc", json_new_str(spec->name));
    json_obj_set(txs, "actor", json_new_str(actor));
    json_obj_set(txs, "redactions", json_new_int(total_redactions));
    char *txs_str = json_stringify(txs, 0);
    sse_send(fd, "tx-start", txs_str);
    free(txs_str);
    json_free(txs);

    /* Build messages */
    JsonVal *messages = json_new_arr();
    JsonVal *sys_m = json_new_obj();
    json_obj_set(sys_m, "role", json_new_str("system"));
    json_obj_set(sys_m, "content", json_new_str(spec->system_prompt));
    json_arr_push(messages, sys_m);

    if (use_session) append_session_history_to_messages(session_id, messages);

    StrBuf user_content; sb_init(&user_content);
    sb_append(&user_content, safe_intent);
    if (safe_ctx_json && strcmp(safe_ctx_json, "null") != 0) {
        sb_append(&user_content, "\n\nContext:\n");
        sb_append(&user_content, safe_ctx_json);
    }
    JsonVal *usr_m = json_new_obj();
    json_obj_set(usr_m, "role", json_new_str("user"));
    json_obj_set(usr_m, "content", json_new_str(user_content.data));
    json_arr_push(messages, usr_m);

    /* Build OpenAI tools definition array */
    JsonVal *tools_arr = NULL;
    if (spec->tools_len > 0) {
        tools_arr = json_new_arr();
        for (size_t i = 0; i < spec->tools_len; i++) {
            JsonVal *t = json_new_obj();
            json_obj_set(t, "type", json_new_str("function"));
            JsonVal *fn = json_new_obj();
            json_obj_set(fn, "name", json_new_str(spec->tools[i].name ? spec->tools[i].name : ""));
            json_obj_set(fn, "description", json_new_str(spec->tools[i].description ? spec->tools[i].description : ""));
            JsonVal *p = json_parse(spec->tools[i].parameters_json ? spec->tools[i].parameters_json : "{\"type\":\"object\"}");
            json_obj_set(fn, "parameters", p ? p : json_new_obj());
            json_obj_set(t, "function", fn);
            json_arr_push(tools_arr, t);
        }
    }

    int write_committed = 0;
    JsonVal *executed_calls = json_new_arr();
    int repair_hops = 0;
    int finished = 0;

    for (int hop = 0; hop < 6 && !finished; hop++) {
        JsonVal *llm_req = json_new_obj();
        json_obj_set(llm_req, "model", json_new_str(G.llm_model));
        json_obj_set(llm_req, "stream", json_new_bool(1));
        json_obj_set(llm_req, "messages", json_clone(messages));
        if (tools_arr) json_obj_set(llm_req, "tools", json_clone(tools_arr));
        char *llm_req_str = json_stringify(llm_req, 0);
        json_free(llm_req);

        LlmHopResult hr = call_llm_streaming(fd, tx_id, llm_req_str, allowed_tpls, allowed_len);
        free(llm_req_str);

        if (!hr.ok) {
            JsonVal *ev = json_new_obj();
            json_obj_set(ev, "tx_id", json_new_str(tx_id));
            json_obj_set(ev, "reason", json_new_str(hr.err ? hr.err : "llm failure"));
            json_obj_set(ev, "mutated", json_new_bool(write_committed));
            json_obj_set(ev, "executed_calls", json_clone(executed_calls));
            char *s = json_stringify(ev, 0);
            sse_send(fd, write_committed ? "partial-commit" : "rollback", s);
            free(s); json_free(ev);
            free_llm_hop(&hr);
            finished = 1;
            break;
        }

        if (hr.tc_len > 0) {
            /* Append assistant message with tool_calls */
            JsonVal *am = json_new_obj();
            json_obj_set(am, "role", json_new_str("assistant"));
            json_obj_set(am, "content", json_new_null());
            JsonVal *tca = json_new_arr();
            for (size_t i = 0; i < hr.tc_len; i++) {
                JsonVal *tc = json_new_obj();
                const char *cid = hr.tool_calls[i].id ? hr.tool_calls[i].id : "call_1";
                json_obj_set(tc, "id", json_new_str(cid));
                json_obj_set(tc, "type", json_new_str("function"));
                JsonVal *fn = json_new_obj();
                json_obj_set(fn, "name", json_new_str(hr.tool_calls[i].name ? hr.tool_calls[i].name : ""));
                json_obj_set(fn, "arguments", json_new_str(hr.tool_calls[i].args.data ? hr.tool_calls[i].args.data : "{}"));
                json_obj_set(tc, "function", fn);
                json_arr_push(tca, tc);
            }
            json_obj_set(am, "tool_calls", tca);
            json_arr_push(messages, am);

            int aborted = 0;
            for (size_t i = 0; i < hr.tc_len && !aborted; i++) {
                const char *cid = hr.tool_calls[i].id ? hr.tool_calls[i].id : "call_1";
                const char *tname = hr.tool_calls[i].name ? hr.tool_calls[i].name : "";
                const char *args_raw = (hr.tool_calls[i].args.data && hr.tool_calls[i].args.len > 0) ? hr.tool_calls[i].args.data : "{}";

                CprocTool *tool = NULL;
                for (size_t k = 0; k < spec->tools_len; k++) {
                    if (spec->tools[k].name && strcmp(spec->tools[k].name, tname) == 0) {
                        tool = &spec->tools[k];
                        break;
                    }
                }
                if (!tool) {
                    JsonVal *rb = json_new_obj();
                    json_obj_set(rb, "txId", json_new_str(tx_id));
                    json_obj_set(rb, "reason", json_new_str("unknown tool"));
                    char *s = json_stringify(rb, 0);
                    sse_send(fd, write_committed ? "partial-commit" : "rollback", s);
                    free(s); json_free(rb);
                    aborted = 1; finished = 1;
                    break;
                }

                /* Deterministic Schema Pre-Validation + 1-Hop Repair */
                char *val_errs = dvcr_validate_tool_args(args_raw, tool->parameters_json);
                if (val_errs) {
                    if (repair_hops < 1) {
                        repair_hops++;
                        JsonVal *tm = json_new_obj();
                        json_obj_set(tm, "role", json_new_str("tool"));
                        json_obj_set(tm, "tool_call_id", json_new_str(cid));
                        StrBuf eb; sb_init(&eb);
                        sb_append_fmt(&eb, "{\"validation_errors\":%s,\"instruction\":\"Fix the arguments to match the tool schema and retry.\"}", val_errs);
                        json_obj_set(tm, "content", json_new_str(eb.data));
                        sb_free(&eb);
                        json_arr_push(messages, tm);
                        free(val_errs);
                        continue;
                    }
                    free(val_errs);
                    JsonVal *rb = json_new_obj();
                    json_obj_set(rb, "tx_id", json_new_str(tx_id));
                    json_obj_set(rb, "reason", json_new_str("tool arguments failed schema validation"));
                    json_obj_set(rb, "mutated", json_new_bool(write_committed));
                    json_obj_set(rb, "executed_calls", json_clone(executed_calls));
                    char *s = json_stringify(rb, 0);
                    sse_send(fd, write_committed ? "partial-commit" : "rollback", s);
                    free(s); json_free(rb);
                    aborted = 1; finished = 1;
                    break;
                }

                /* HITL Gate for effect="write" */
                const char *approved_by = NULL;
                if (tool->effect && strcmp(tool->effect, "write") == 0) {
                    int64_t exp_at = now_ms() + 300000LL;
                    char *args_sha = dvcr_hash_args(args_raw);
                    char *tok = dvcr_sign_approval(G.approval_secret, tx_id, cid, tool->name, args_raw, actor, exp_at);

                    PendingApproval pa;
                    memset(&pa, 0, sizeof(pa));
                    pa.tx_id = strdup(tx_id);
                    pa.call_id = strdup(cid);
                    pa.tool = strdup(tool->name);
                    pa.args_json = strdup(args_raw);
                    pa.actor = strdup(actor);
                    pa.expires_at = exp_at;
                    pthread_mutex_init(&pa.mu, NULL);
                    pthread_cond_init(&pa.cv, NULL);

                    pthread_mutex_lock(&G.approvals_mu);
                    pa.next = G.approvals;
                    G.approvals = &pa;
                    pthread_mutex_unlock(&G.approvals_mu);

                    JsonVal *ae = json_new_obj();
                    json_obj_set(ae, "tx_id", json_new_str(tx_id));
                    json_obj_set(ae, "call_id", json_new_str(cid));
                    json_obj_set(ae, "tool", json_new_str(tool->name));
                    JsonVal *ap = json_parse(args_raw);
                    json_obj_set(ae, "args", ap ? ap : json_new_obj());
                    json_obj_set(ae, "args_sha256", json_new_str(args_sha ? args_sha : ""));
                    json_obj_set(ae, "actor", json_new_str(actor));
                    json_obj_set(ae, "expires_at", json_new_int(exp_at));
                    json_obj_set(ae, "approval_token", json_new_str(tok));
                    char *aes = json_stringify(ae, 0);
                    sse_send(fd, "approval-required", aes);
                    free(aes); json_free(ae); free(tok); free(args_sha);

                    struct timespec ts;
                    clock_gettime(CLOCK_REALTIME, &ts);
                    ts.tv_sec += 60;
                    pthread_mutex_lock(&pa.mu);
                    while (!pa.resolved) {
                        if (pthread_cond_timedwait(&pa.cv, &pa.mu, &ts) == ETIMEDOUT) break;
                    }
                    int was_approved = pa.resolved && pa.approved;
                    pthread_mutex_unlock(&pa.mu);

                    /* Remove from global list */
                    pthread_mutex_lock(&G.approvals_mu);
                    PendingApproval **pp = &G.approvals;
                    while (*pp) {
                        if (*pp == &pa) { *pp = pa.next; break; }
                        pp = &(*pp)->next;
                    }
                    pthread_mutex_unlock(&G.approvals_mu);

                    pthread_mutex_destroy(&pa.mu);
                    pthread_cond_destroy(&pa.cv);
                    free(pa.tx_id); free(pa.call_id); free(pa.tool); free(pa.args_json); free(pa.actor);

                    if (!was_approved) {
                        JsonVal *rb = json_new_obj();
                        json_obj_set(rb, "tx_id", json_new_str(tx_id));
                        json_obj_set(rb, "reason", json_new_str("user_denied"));
                        json_obj_set(rb, "mutated", json_new_bool(write_committed));
                        json_obj_set(rb, "executed_calls", json_clone(executed_calls));
                        char *s = json_stringify(rb, 0);
                        sse_send(fd, write_committed ? "partial-commit" : "rollback", s);
                        free(s); json_free(rb);
                        aborted = 1; finished = 1;
                        break;
                    }
                    approved_by = actor;
                }

                /* Execute Tool */
                int tok_ok = 0;
                JsonVal *t_res = execute_tool_call(tool, args_raw, tx_id, cid, actor, approved_by, &tok_ok);
                if (tok_ok && tool->effect && strcmp(tool->effect, "write") == 0) {
                    write_committed = 1;
                    JsonVal *ec = json_new_obj();
                    json_obj_set(ec, "call_id", json_new_str(cid));
                    json_obj_set(ec, "tool", json_new_str(tool->name));
                    json_arr_push(executed_calls, ec);
                }
                char *tres_str = json_stringify(t_res, 0);

                JsonVal *trev = json_new_obj();
                json_obj_set(trev, "txId", json_new_str(tx_id));
                json_obj_set(trev, "callId", json_new_str(cid));
                json_obj_set(trev, "tool", json_new_str(tool->name));
                json_obj_set(trev, "ok", json_new_bool(tok_ok));
                json_obj_set(trev, "result", t_res);
                char *trev_s = json_stringify(trev, 0);
                sse_send(fd, "tool-result", trev_s);
                free(trev_s); json_free(trev);

                JsonVal *tm = json_new_obj();
                json_obj_set(tm, "role", json_new_str("tool"));
                json_obj_set(tm, "tool_call_id", json_new_str(cid));
                json_obj_set(tm, "content", json_new_str(tres_str));
                json_arr_push(messages, tm);
                free(tres_str);
            }
            free_llm_hop(&hr);
            continue;
        }

        /* Verify slot constraints */
        int verify_ok = 1;
        char verify_err[256] = "";
        for (size_t i = 0; i < spec->constraints_len; i++) {
            SlotConstraint *sc = &spec->constraints[i];
            const char *sv = json_obj_get_str(hr.final_slots, sc->slot);
            if (sc->required && (!sv || !sv[0])) {
                verify_ok = 0;
                snprintf(verify_err, sizeof(verify_err), "missing required slot: %s", sc->slot);
                break;
            }
            if (sv) {
                int sl = (int)strlen(sv);
                if (sc->min_len >= 0 && sl < sc->min_len) {
                    verify_ok = 0;
                    snprintf(verify_err, sizeof(verify_err), "slot %s below minLength", sc->slot);
                    break;
                }
                if (sc->max_len >= 0 && sl > sc->max_len) {
                    verify_ok = 0;
                    snprintf(verify_err, sizeof(verify_err), "slot %s exceeds maxLength", sc->slot);
                    break;
                }
            }
        }

        if (verify_ok) {
            if (use_session) commit_session_turn(session_id, user_content.data, hr.raw_content ? hr.raw_content : "{}");
            JsonVal *cm = json_new_obj();
            json_obj_set(cm, "tx_id", json_new_str(tx_id));
            json_obj_set(cm, "template", json_new_str(hr.final_template ? hr.final_template : ""));
            json_obj_set(cm, "slots", json_clone(hr.final_slots));
            json_obj_set(cm, "mutated", json_new_bool(write_committed));
            json_obj_set(cm, "executed_calls", json_clone(executed_calls));
            char *s = json_stringify(cm, 0);
            sse_send(fd, "commit", s);
            free(s); json_free(cm);
        } else {
            JsonVal *rb = json_new_obj();
            json_obj_set(rb, "tx_id", json_new_str(tx_id));
            json_obj_set(rb, "reason", json_new_str(verify_err));
            json_obj_set(rb, "mutated", json_new_bool(write_committed));
            json_obj_set(rb, "executed_calls", json_clone(executed_calls));
            char *s = json_stringify(rb, 0);
            sse_send(fd, write_committed ? "partial-commit" : "rollback", s);
            free(s); json_free(rb);
        }

        free_llm_hop(&hr);
        finished = 1;
    }

    json_free(executed_calls);
    sb_free(&user_content);
    json_free(tools_arr);
    json_free(messages);
    free(allowed_tpls);
    free(safe_intent);
    free(safe_ctx_json);
    free(tx_id);
    free(actor);
    free_cproc(spec);
    json_free(body);
}

static void *client_thread(void *arg) {
    int fd = *(int *)arg;
    free(arg);

    HttpReq req;
    if (!read_http_request(fd, &req)) {
        close(fd);
        return NULL;
    }

    if (strcmp(req.method, "GET") == 0 && strcmp(req.path, "/health") == 0) {
        JsonVal *h = json_new_obj();
        json_obj_set(h, "status", json_new_str("ok"));
        json_obj_set(h, "ok", json_new_bool(1));
        json_obj_set(h, "runtime", json_new_str("c"));
        json_obj_set(h, "rfc", json_new_str("0001-v0.4"));
        json_obj_set(h, "version", json_new_str("0.4.0"));
        JsonVal *procs = json_new_arr();
        DIR *d = opendir(G.cprocs_dir);
        if (d) {
            struct dirent *de;
            while ((de = readdir(d)) != NULL) {
                size_t n = strlen(de->d_name);
                if (n > 6 && strcmp(de->d_name + n - 6, ".cproc") == 0) {
                    char base[256];
                    size_t bl = n - 6 < sizeof(base) - 1 ? n - 6 : sizeof(base) - 1;
                    memcpy(base, de->d_name, bl);
                    base[bl] = '\0';
                    json_arr_push(procs, json_new_str(base));
                }
            }
            closedir(d);
        }
        json_obj_set(h, "procedures", procs);
        char *s = json_stringify(h, 0);
        http_send_json(fd, 200, "OK", s);
        free(s); json_free(h);
    } else if (strcmp(req.method, "GET") == 0 && strcmp(req.path, "/RFC-0001.txt") == 0) {
        char p[1024];
        snprintf(p, sizeof(p), "%s/RFC-0001.txt", G.docs_dir);
        size_t len = 0;
        char *txt = read_entire_file(p, &len);
        if (txt) {
            http_send_response(fd, 200, "OK", "text/plain; charset=utf-8", txt, len);
            free(txt);
        } else {
            http_send_json(fd, 404, "Not Found", "{\"error\":\"RFC-0001.txt not found\"}");
        }
    } else if (strcmp(req.method, "GET") == 0 && strcmp(req.path, "/spec") == 0) {
        const char *html = "<!doctype html><html><head><meta charset=\"utf-8\"><title>RFC-0001 — A-HTML &amp; DVCR v0.4</title></head><body><h1>RFC-0001 v0.4 — A-HTML &amp; DVCR</h1><p><a href=\"/RFC-0001.txt\">Download RFC-0001.txt</a></p></body></html>";
        http_send_response(fd, 200, "OK", "text/html; charset=utf-8", html, strlen(html));
    } else if (strcmp(req.method, "POST") == 0 && strcmp(req.path, "/cproc/approve") == 0) {
        handle_approve(fd, &req, NULL);
    } else if (strcmp(req.method, "POST") == 0 && strncmp(req.path, "/cproc/tx/", 10) == 0) {
        const char *tx_start = req.path + 10;
        const char *dec_suffix = strstr(tx_start, "/decision");
        if (dec_suffix && dec_suffix[9] == '\0') {
            char tx_buf[256];
            size_t tl = (size_t)(dec_suffix - tx_start);
            if (tl >= sizeof(tx_buf)) tl = sizeof(tx_buf) - 1;
            memcpy(tx_buf, tx_start, tl);
            tx_buf[tl] = '\0';
            handle_approve(fd, &req, tx_buf);
        } else {
            http_send_json(fd, 404, "Not Found", "{\"error\":\"not found\"}");
        }
    } else if (strcmp(req.method, "POST") == 0 && strncmp(req.path, "/cproc/", 7) == 0) {
        handle_cproc(fd, &req, req.path + 7);
    } else {
        http_send_json(fd, 404, "Not Found", "{\"error\":\"not found\"}");
    }

    free_http_req(&req);
    close(fd);
    return NULL;
}

/* ======================== Built-In Conformance Vector Runner ======================== */

static int run_vectors(const char *dir) {
    char path[1024];
    int failed = 0;

    /* 1. slot-parser.json */
    int sp_fail = 0;
    snprintf(path, sizeof(path), "%s/slot-parser.json", dir);
    char *raw = read_entire_file(path, NULL);
    JsonVal *doc = json_parse(raw); free(raw);
    JsonVal *cases = doc ? json_obj_get(doc, "cases") : NULL;
    if (!cases || cases->type != J_ARR) { fprintf(stderr, "Failed to load slot-parser.json\n"); return 1; }
    for (size_t i = 0; i < cases->arr_len; i++) {
        JsonVal *c = cases->arr_items[i];
        const char *name = json_obj_get_str(c, "name");
        JsonVal *at = json_obj_get(c, "allowed_templates");
        JsonVal *as = json_obj_get(c, "allowed_slots");
        const char **tpls = NULL, **slots = NULL;
        size_t tlen = 0, slen = 0;
        if (at && at->type == J_ARR && at->arr_len > 0) {
            tpls = (const char **)malloc(at->arr_len * sizeof(char *));
            for (size_t k = 0; k < at->arr_len; k++) tpls[tlen++] = at->arr_items[k]->str_val;
        }
        if (as && as->type == J_ARR && as->arr_len > 0) {
            slots = (const char **)malloc(as->arr_len * sizeof(char *));
            for (size_t k = 0; k < as->arr_len; k++) slots[slen++] = as->arr_items[k]->str_val;
        }
        dvcr_slot_parser_t *sp = dvcr_slot_parser_new_ex(tpls, tlen, slots, slen);
        free(tpls); free(slots);

        JsonVal *chunks = json_obj_get(c, "chunks");
        int delta_cnt = 0;
        for (size_t k = 0; chunks && k < chunks->arr_len; k++) {
            char *evs = dvcr_slot_parser_push(sp, chunks->arr_items[k]->str_val, chunks->arr_items[k]->str_len);
            JsonVal *ev_arr = json_parse(evs);
            free(evs);
            for (size_t j = 0; ev_arr && ev_arr->type == J_ARR && j < ev_arr->arr_len; j++) {
                const char *tp = json_obj_get_str(ev_arr->arr_items[j], "type");
                if (tp && strcmp(tp, "delta") == 0) delta_cnt++;
            }
            json_free(ev_arr);
        }
        char *fin_s = dvcr_slot_parser_finalize(sp);
        JsonVal *fin = json_parse(fin_s); free(fin_s);
        dvcr_slot_parser_free(sp);

        JsonVal *exp_err = json_obj_get(c, "expect_error");
        int expect_ok = !(exp_err && exp_err->type == J_BOOL && exp_err->bool_val);
        int got_ok = json_obj_get(fin, "ok")->bool_val;
        if (got_ok != expect_ok) {
            fprintf(stderr, "FAIL slot-parser %s: ok=%d expected %d\n", name, got_ok, expect_ok);
            sp_fail++;
        } else if (expect_ok) {
            const char *et = json_obj_get_str(c, "expect_template");
            const char *gt = json_obj_get_str(fin, "template");
            char *es = json_stringify(json_obj_get(c, "expect_slots"), 1);
            char *gs = json_stringify(json_obj_get(fin, "slots"), 1);
            if (strcmp(et, gt) != 0 || strcmp(es, gs) != 0) {
                fprintf(stderr, "FAIL slot-parser %s:\n  got tpl=%s slots=%s\n  exp tpl=%s slots=%s\n", name, gt, gs, et, es);
                sp_fail++;
            }
            free(es); free(gs);
        } else {
            JsonVal *edc = json_obj_get(c, "expect_delta_count");
            if (edc && edc->type == J_NUM && delta_cnt != (int)edc->num_val) {
                fprintf(stderr, "FAIL slot-parser %s: delta_cnt=%d exp=%d\n", name, delta_cnt, (int)edc->num_val);
                sp_fail++;
            }
        }
        json_free(fin);
    }
    json_free(doc);
    failed += sp_fail;
    if (!sp_fail) printf("  ✓ slot-parser.json\n");

    /* 2. dlp.json */
    int dlp_fail = 0;
    snprintf(path, sizeof(path), "%s/dlp.json", dir);
    raw = read_entire_file(path, NULL);
    doc = json_parse(raw); free(raw);
    cases = doc ? json_obj_get(doc, "cases") : NULL;
    for (size_t i = 0; cases && i < cases->arr_len; i++) {
        JsonVal *c = cases->arr_items[i];
        const char *name = json_obj_get_str(c, "name");
        char *in_s = json_stringify(json_obj_get(c, "input"), 0);
        char *pol_s = json_stringify(json_obj_get(c, "policy"), 0);
        char *res_s = dvcr_redact_with_policy(in_s, pol_s);
        free(in_s); free(pol_s);
        JsonVal *res = json_parse(res_s); free(res_s);

        char *got_red = json_stringify(json_obj_get(res, "redacted"), 1);
        char *exp_red = json_stringify(json_obj_get(c, "expect_redacted"), 1);
        char *got_hits = json_stringify(json_obj_get(res, "hits"), 1);
        char *exp_hits = json_stringify(json_obj_get(c, "expect_hits"), 1);
        if (strcmp(got_red, exp_red) != 0 || strcmp(got_hits, exp_hits) != 0) {
            fprintf(stderr, "FAIL dlp %s:\n  got red=%s hits=%s\n  exp red=%s hits=%s\n",
                    name, got_red, got_hits, exp_red, exp_hits);
            dlp_fail++;
        }
        free(got_red); free(exp_red); free(got_hits); free(exp_hits);
        json_free(res);
    }
    json_free(doc);
    failed += dlp_fail;
    if (!dlp_fail) printf("  ✓ dlp.json\n");

    /* 3. approval-hmac.json */
    int hmac_fail = 0;
    snprintf(path, sizeof(path), "%s/approval-hmac.json", dir);
    raw = read_entire_file(path, NULL);
    doc = json_parse(raw); free(raw);
    const char *secret = json_obj_get_str(doc, "secret");
    char *args_s = json_stringify(json_obj_get(doc, "args"), 0);
    char *got_canon = dvcr_canonical_json(args_s);
    char *got_hash = dvcr_hash_args(args_s);
    const char *exp_canon = json_obj_get_str(doc, "expect_canonical_json");
    const char *exp_hash = json_obj_get_str(doc, "expect_args_sha256");
    if (strcmp(got_canon, exp_canon) != 0) {
        fprintf(stderr, "FAIL canonical: got=%s exp=%s\n", got_canon, exp_canon);
        hmac_fail++;
    }
    if (strcmp(got_hash, exp_hash) != 0) {
        fprintf(stderr, "FAIL args_sha256: got=%s exp=%s\n", got_hash, exp_hash);
        hmac_fail++;
    }
    JsonVal *ctx = json_obj_get(doc, "context");
    const char *tx_id = json_obj_get_str(ctx, "txId");
    const char *call_id = json_obj_get_str(ctx, "callId");
    const char *tool = json_obj_get_str(ctx, "tool");
    const char *actor = json_obj_get_str(ctx, "actor");
    int64_t exp_at = json_obj_get(ctx, "expiresAt")->int_val;
    char *got_tok = dvcr_sign_approval(secret, tx_id, call_id, tool, args_s, actor, exp_at);
    const char *exp_tok = json_obj_get_str(doc, "expect_approval_token");
    if (strcmp(got_tok, exp_tok) != 0) {
        fprintf(stderr, "FAIL token: got=%s exp=%s\n", got_tok, exp_tok);
        hmac_fail++;
    }
    JsonVal *vc = json_obj_get(doc, "verify_cases");
    for (size_t i = 0; vc && i < vc->arr_len; i++) {
        JsonVal *c = vc->arr_items[i];
        int64_t now = json_obj_get(c, "now_ms")->int_val;
        int exp_ok = json_obj_get(c, "expect_ok")->bool_val;
        JsonVal *ov = json_obj_get(c, "override");
        const char *v_actor = json_obj_get_str(ov, "actor");
        const char *v_tok = json_obj_get_str(ov, "token");
        const char *v_ah = json_obj_get_str(ov, "argsHash");
        int got_ok;
        if (v_ah) {
            /* Tampered argsHash -> verify against different args JSON */
            got_ok = dvcr_verify_approval(secret, v_tok ? v_tok : got_tok, tx_id, call_id, tool,
                                          "{\"tampered\":true}", v_actor ? v_actor : actor, exp_at, now);
        } else {
            got_ok = dvcr_verify_approval(secret, v_tok ? v_tok : got_tok, tx_id, call_id, tool,
                                          args_s, v_actor ? v_actor : actor, exp_at, now);
        }
        if (got_ok != exp_ok) {
            fprintf(stderr, "FAIL verify_case %s: got=%d exp=%d\n", json_obj_get_str(c, "name"), got_ok, exp_ok);
            hmac_fail++;
        }
    }
    free(args_s); free(got_canon); free(got_hash); free(got_tok);
    json_free(doc);
    failed += hmac_fail;
    if (!hmac_fail) printf("  ✓ approval-hmac.json\n");

    /* 4. tool-validator.json */
    int val_fail = 0;
    snprintf(path, sizeof(path), "%s/tool-validator.json", dir);
    raw = read_entire_file(path, NULL);
    doc = json_parse(raw); free(raw);
    char *schema_s = json_stringify(json_obj_get(doc, "schema"), 0);
    JsonVal *tvc = json_obj_get(doc, "cases");
    for (size_t i = 0; tvc && i < tvc->arr_len; i++) {
        JsonVal *c = tvc->arr_items[i];
        char *a_s = json_stringify(json_obj_get(c, "args"), 0);
        char *errs = dvcr_validate_tool_args(a_s, schema_s);
        free(a_s);
        int got_ok = (errs == NULL);
        int exp_ok = json_obj_get(c, "expect_ok")->bool_val;
        if (got_ok != exp_ok) {
            fprintf(stderr, "FAIL tool-validator %s: got=%d exp=%d errs=%s\n",
                    json_obj_get_str(c, "name"), got_ok, exp_ok, errs ? errs : "none");
            val_fail++;
        }
        free(errs);
    }
    free(schema_s);
    json_free(doc);
    failed += val_fail;
    if (!val_fail) printf("  ✓ tool-validator.json\n");

    if (failed == 0) {
        printf("PASS: 4/4 shared DVCR conformance JSON vectors passed in dvcr-c (libdvcr)!\n");
        return 0;
    }
    return 1;
}

static void env_copy(char *dst, size_t cap, const char *name, const char *def) {
    const char *v = getenv(name);
    snprintf(dst, cap, "%s", (v && v[0]) ? v : def);
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--test-vectors") == 0 && i + 1 < argc) {
            return run_vectors(argv[i + 1]);
        }
    }

    memset(&G, 0, sizeof(G));
    pthread_mutex_init(&G.approvals_mu, NULL);
    pthread_mutex_init(&G.sessions_mu, NULL);
    pthread_mutex_init(&G.jwks_mu, NULL);

    env_copy(G.host, sizeof(G.host), "HOST", "127.0.0.1");
    const char *pstr = getenv("PORT");
    G.port = (pstr && pstr[0]) ? atoi(pstr) : 3000;
    env_copy(G.llm_base_url, sizeof(G.llm_base_url), "LLM_BASE_URL", "http://127.0.0.1:9931/v1");
    env_copy(G.llm_model, sizeof(G.llm_model), "LLM_MODEL", "local-model");
    env_copy(G.llm_api_key, sizeof(G.llm_api_key), "LLM_API_KEY", "");
    env_copy(G.cprocs_dir, sizeof(G.cprocs_dir), "CPROCS_DIR", "./cprocs");
    env_copy(G.public_dir, sizeof(G.public_dir), "PUBLIC_DIR", "./public");
    env_copy(G.docs_dir, sizeof(G.docs_dir), "DOCS_DIR", "./docs");
    const char *hs = getenv("APPROVAL_HMAC_SECRET");
    if (hs && hs[0]) snprintf(G.approval_secret, sizeof(G.approval_secret), "%s", hs);
    else env_copy(G.approval_secret, sizeof(G.approval_secret), "APPROVAL_SECRET", "dev-secret-change-me");
    env_copy(G.auth_mode, sizeof(G.auth_mode), "AUTH_MODE", "header");
    env_copy(G.oidc_jwks_url, sizeof(G.oidc_jwks_url), "OIDC_JWKS_URL", "");
    env_copy(G.oidc_jwks_path, sizeof(G.oidc_jwks_path), "OIDC_JWKS_PATH", "");
    env_copy(G.oidc_issuer, sizeof(G.oidc_issuer), "OIDC_ISSUER", "");
    env_copy(G.oidc_audience, sizeof(G.oidc_audience), "OIDC_AUDIENCE", "");

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { perror("socket"); return 1; }
    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)G.port);
    inet_pton(AF_INET, G.host, &addr.sin_addr);

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        close(srv);
        return 1;
    }
    if (listen(srv, 64) < 0) {
        perror("listen");
        close(srv);
        return 1;
    }

    printf("dvcr-c (RFC-0001 v0.4) listening on http://%s:%d\n", G.host, G.port);
    fflush(stdout);

    for (;;) {
        int cfd = accept(srv, NULL, NULL);
        if (cfd < 0) continue;
        int *pfd = (int *)malloc(sizeof(int));
        *pfd = cfd;
        pthread_t th;
        if (pthread_create(&th, NULL, client_thread, pfd) == 0) {
            pthread_detach(th);
        } else {
            free(pfd);
            close(cfd);
        }
    }
    return 0;
}
