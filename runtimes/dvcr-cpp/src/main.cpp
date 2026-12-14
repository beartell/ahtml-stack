#include "../include/dvcr.hpp"

extern "C" {
#include "dvcr_json.h"
}

#include <arpa/inet.h>
#include <netdb.h>
#include <netinet/in.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <vector>

namespace fs = std::filesystem;

/* ======================== RAII JsonVal Wrapper ======================== */

struct JsonDeleter {
    void operator()(JsonVal *v) const noexcept { json_free(v); }
};
using JsonPtr = std::unique_ptr<JsonVal, JsonDeleter>;

static JsonPtr parse_json(const std::string &s) {
    return JsonPtr(json_parse_n(s.data(), s.size()));
}
static std::string to_json(const JsonVal *v, bool canonical = false) {
    return dvcr::take_string(json_stringify(v, canonical ? 1 : 0));
}
static std::string get_str(const JsonVal *obj, const char *k, const std::string &def = "") {
    const char *s = json_obj_get_str(obj, k);
    return s ? std::string(s) : def;
}

static int64_t now_ms() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

static std::optional<std::string> read_file(const fs::path &p) {
    std::ifstream ifs(p, std::ios::binary);
    if (!ifs) return std::nullopt;
    std::ostringstream oss;
    oss << ifs.rdbuf();
    return oss.str();
}

static std::string trim(std::string_view sv) {
    while (!sv.empty() && (sv.front() == ' ' || sv.front() == '\t' || sv.front() == '\r' || sv.front() == '\n'))
        sv.remove_prefix(1);
    while (!sv.empty() && (sv.back() == ' ' || sv.back() == '\t' || sv.back() == '\r' || sv.back() == '\n'))
        sv.remove_suffix(1);
    return std::string(sv);
}

static std::string to_lower(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

static std::string env_str(const char *k, const std::string &def = "") {
    const char *v = std::getenv(k);
    return (v && v[0]) ? std::string(v) : def;
}

/* ======================== .cproc TOML Parser (C++20) ======================== */

struct ToolSpec {
    std::string name;
    std::string description;
    std::string effect = "read";
    std::string transport = "http";
    std::string endpoint;
    std::string mcp_tool;
    std::string parameters_json = R"({"type":"object"})";
};

struct CprocSpec {
    std::string name;
    std::string system_prompt = "You are a structured A-HTML assistant. Output valid JSON with template and slots.";
    std::vector<std::string> allowed_templates;
    std::string dlp_policy_json = R"({"enabled":true})";
    std::vector<ToolSpec> tools;
};

static std::string unquote_toml(const std::string &s) {
    if (s.size() >= 2 && ((s.front() == '"' && s.back() == '"') || (s.front() == '\'' && s.back() == '\''))) {
        std::string out;
        for (size_t i = 1; i + 1 < s.size(); ++i) {
            if (s.front() == '"' && s[i] == '\\' && i + 2 < s.size()) {
                ++i;
                if (s[i] == 'n') out.push_back('\n');
                else if (s[i] == 't') out.push_back('\t');
                else out.push_back(s[i]);
            } else {
                out.push_back(s[i]);
            }
        }
        return out;
    }
    return s;
}

static std::vector<std::string> parse_toml_array(const std::string &val) {
    std::vector<std::string> res;
    auto lb = val.find('[');
    if (lb == std::string::npos) return res;
    size_t i = lb + 1;
    while (i < val.size() && val[i] != ']') {
        while (i < val.size() && (val[i] == ' ' || val[i] == ',' || val[i] == '\t' || val[i] == '\n' || val[i] == '\r')) ++i;
        if (i < val.size() && (val[i] == '"' || val[i] == '\'')) {
            char q = val[i++];
            size_t st = i;
            while (i < val.size() && val[i] != q) {
                if (val[i] == '\\' && i + 1 < val.size()) ++i;
                ++i;
            }
            res.emplace_back(val.substr(st, i - st));
            if (i < val.size() && val[i] == q) ++i;
        } else {
            break;
        }
    }
    return res;
}

static void merge_tool_schema(ToolSpec &tl, const std::string &key, const std::string &val) {
    auto schema = parse_json(tl.parameters_json);
    if (!schema || schema->type != J_OBJ) {
        schema.reset(json_new_obj());
        json_obj_set(schema.get(), "type", json_new_str("object"));
    }
    if (key == "params") {
        JsonVal *props = json_obj_get(schema.get(), "properties");
        if (!props || props->type != J_OBJ) {
            props = json_new_obj();
            json_obj_set(schema.get(), "properties", props);
        }
        auto lb = val.find('{');
        if (lb != std::string::npos) {
            size_t i = lb + 1;
            while (i < val.size() && val[i] != '}') {
                while (i < val.size() && (val[i] == ' ' || val[i] == ',' || val[i] == '\t')) ++i;
                if (i >= val.size() || val[i] == '}') break;
                size_t ks = i;
                while (i < val.size() && val[i] != '=' && val[i] != ' ' && val[i] != '}') ++i;
                std::string k = val.substr(ks, i - ks);
                while (i < val.size() && val[i] != '=') ++i;
                if (i >= val.size()) break;
                ++i;
                while (i < val.size() && (val[i] == ' ' || val[i] == '\t')) ++i;
                std::string v = "string";
                if (i < val.size() && (val[i] == '"' || val[i] == '\'')) {
                    char q = val[i++];
                    size_t vs = i;
                    while (i < val.size() && val[i] != q) ++i;
                    v = val.substr(vs, i - vs);
                    if (i < val.size() && val[i] == q) ++i;
                }
                const char *tp = "string";
                if (v.rfind("integer", 0) == 0 || v.rfind("int", 0) == 0) tp = "integer";
                else if (v.rfind("number", 0) == 0) tp = "number";
                else if (v.rfind("boolean", 0) == 0 || v.rfind("bool", 0) == 0) tp = "boolean";
                else if (v.rfind("array", 0) == 0) tp = "array";
                JsonVal *ps = json_new_obj();
                json_obj_set(ps, "type", json_new_str(tp));
                json_obj_set(props, k.c_str(), ps);
            }
        }
    } else if (key == "required") {
        JsonVal *ra = json_new_arr();
        for (const auto &r : parse_toml_array(val)) json_arr_push(ra, json_new_str(r.c_str()));
        json_obj_set(schema.get(), "required", ra);
    }
    tl.parameters_json = to_json(schema.get());
}

static std::optional<CprocSpec> parse_cproc_file(const fs::path &p, const std::string &fallback_name) {
    auto content = read_file(p);
    if (!content) return std::nullopt;

    CprocSpec spec;
    spec.name = fallback_name;
    std::string section;
    bool in_ml = false;
    std::string ml_key;
    std::string ml_buf;

    std::istringstream iss(*content);
    std::string line;
    while (std::getline(iss, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (in_ml) {
            auto end3 = line.find("\"\"\"");
            if (end3 != std::string::npos) {
                ml_buf += line.substr(0, end3);
                in_ml = false;
                if (ml_key == "system_prompt" || ml_key == "system") spec.system_prompt = ml_buf;
                ml_buf.clear();
            } else {
                ml_buf += line + "\n";
            }
            continue;
        }
        std::string t = trim(line);
        if (t.empty() || t[0] == '#') continue;

        if (t.rfind("[[", 0) == 0) {
            auto cl = t.find("]]");
            if (cl != std::string::npos) {
                section = trim(t.substr(2, cl - 2));
                if (section == "tool" || section == "tools") {
                    section = "tool";
                    spec.tools.emplace_back();
                }
            }
            continue;
        }
        if (t[0] == '[') {
            auto cl = t.find(']');
            if (cl != std::string::npos) section = trim(t.substr(1, cl - 1));
            continue;
        }
        auto eq = t.find('=');
        if (eq == std::string::npos) continue;
        std::string key = trim(t.substr(0, eq));
        std::string val = trim(t.substr(eq + 1));

        if (val.rfind("\"\"\"", 0) == 0) {
            std::string rest = val.substr(3);
            auto end3 = rest.find("\"\"\"");
            if (end3 != std::string::npos) {
                if (key == "system_prompt" || key == "system") spec.system_prompt = rest.substr(0, end3);
            } else {
                in_ml = true;
                ml_key = key;
                ml_buf = rest.empty() ? "" : (rest + "\n");
            }
            continue;
        }

        bool inq = false;
        for (size_t i = 0; i < val.size(); ++i) {
            if (val[i] == '"' && (i == 0 || val[i - 1] != '\\')) inq = !inq;
            else if (!inq && val[i] == '#') { val.resize(i); break; }
        }
        val = trim(val);

        if (section == "tool" && !spec.tools.empty()) {
            auto &tl = spec.tools.back();
            if (key == "name") tl.name = unquote_toml(val);
            else if (key == "description") tl.description = unquote_toml(val);
            else if (key == "effect") tl.effect = unquote_toml(val);
            else if (key == "transport") tl.transport = unquote_toml(val);
            else if (key == "endpoint" || key == "url") tl.endpoint = unquote_toml(val);
            else if (key == "mcp_tool") tl.mcp_tool = unquote_toml(val);
            else if (key == "params" || key == "required") merge_tool_schema(tl, key, val);
            else if (key == "parameters" || key == "parameters_json") tl.parameters_json = unquote_toml(val);
        } else if (section == "dlp") {
            auto pol = parse_json(spec.dlp_policy_json);
            if (!pol) pol.reset(json_new_obj());
            if (key == "enabled") json_obj_set(pol.get(), "enabled", json_new_bool(val == "true" ? 1 : 0));
            else if (key == "rules") {
                JsonVal *ra = json_new_arr();
                for (const auto &r : parse_toml_array(val)) json_arr_push(ra, json_new_str(r.c_str()));
                json_obj_set(pol.get(), "rules", ra);
            }
            spec.dlp_policy_json = to_json(pol.get());
        } else {
            if (key == "name" && (section.empty() || section == "cproc" || section == "procedure"))
                spec.name = unquote_toml(val);
            else if (key == "system_prompt" || key == "system")
                spec.system_prompt = unquote_toml(val);
            else if (key == "allowed_templates" || key == "templates")
                spec.allowed_templates = parse_toml_array(val);
        }
    }
    return spec;
}

/* ======================== Gateway State ======================== */

struct PendingApproval {
    std::string tx_id;
    std::string call_id;
    std::string tool;
    std::string args_json;
    std::string actor;
    int64_t expires_at = 0;
    bool resolved = false;
    bool approved = false;
    std::mutex mu;
    std::condition_variable cv;
};

struct SessionTurn {
    std::string user_msg;
    std::string assistant_msg;
};

struct Gateway {
    std::string host = "127.0.0.1";
    int port = 3000;
    std::string llm_base_url = "http://127.0.0.1:9931/v1";
    std::string llm_model = "local-model";
    std::string llm_api_key;
    std::string cprocs_dir = "./cprocs";
    std::string docs_dir = "./docs";
    std::string approval_secret = "dev-secret-change-me";
    std::string auth_mode = "header";
    std::string oidc_jwks_url;
    std::string oidc_jwks_path;
    std::string oidc_issuer;
    std::string oidc_audience;

    std::atomic<uint64_t> tx_seq{0};
    std::mutex approvals_mu;
    std::unordered_map<std::string, std::shared_ptr<PendingApproval>> approvals;

    std::mutex sessions_mu;
    std::unordered_map<std::string, std::vector<SessionTurn>> sessions;

    std::mutex jwks_mu;
    std::string cached_jwks;
    int64_t cached_jwks_at = 0;
};

static Gateway G;

/* ======================== Socket / HTTP Utilities ======================== */

struct FdGuard {
    int fd = -1;
    explicit FdGuard(int f) : fd(f) {}
    ~FdGuard() { if (fd >= 0) close(fd); }
    FdGuard(const FdGuard &) = delete;
    FdGuard &operator=(const FdGuard &) = delete;
};

static bool send_all(int fd, std::string_view data) {
    size_t sent = 0;
    while (sent < data.size()) {
        ssize_t n = send(fd, data.data() + sent, data.size() - sent, 0);
        if (n <= 0) return false;
        sent += static_cast<size_t>(n);
    }
    return true;
}

static bool parse_url(const std::string &url, std::string &host, int &port, std::string &path) {
    if (url.rfind("http://", 0) != 0) return false;
    std::string rest = url.substr(7);
    auto sl = rest.find('/');
    std::string hp = (sl == std::string::npos) ? rest : rest.substr(0, sl);
    path = (sl == std::string::npos) ? "/" : rest.substr(sl);
    auto col = hp.find(':');
    if (col != std::string::npos) {
        host = hp.substr(0, col);
        port = std::stoi(hp.substr(col + 1));
    } else {
        host = hp;
        port = 80;
    }
    return true;
}

static int tcp_connect(const std::string &host, int port) {
    struct addrinfo hints{}, *res = nullptr;
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    std::string pstr = std::to_string(port);
    if (getaddrinfo(host.c_str(), pstr.c_str(), &hints, &res) != 0 || !res) return -1;
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) { freeaddrinfo(res); return -1; }
    timeval tv{15, 0};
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

static std::string decode_chunked(const std::string &raw) {
    std::string out;
    size_t pos = 0;
    while (pos < raw.size()) {
        auto crlf = raw.find("\r\n", pos);
        if (crlf == std::string::npos) break;
        size_t sz = std::stoul(raw.substr(pos, crlf - pos), nullptr, 16);
        pos = crlf + 2;
        if (sz == 0) break;
        size_t take = std::min(sz, raw.size() - pos);
        out.append(raw, pos, take);
        pos += take;
        if (pos + 2 <= raw.size() && raw[pos] == '\r' && raw[pos + 1] == '\n') pos += 2;
    }
    return out;
}

struct HttpResp {
    int status = 0;
    std::string body;
};

static HttpResp http_request(
    const std::string &method,
    const std::string &url,
    const std::string &extra_headers,
    const std::string &body) {
    HttpResp r;
    std::string host, path;
    int port = 80;
    if (!parse_url(url, host, port, path)) return r;
    FdGuard fd(tcp_connect(host, port));
    if (fd.fd < 0) return r;

    std::ostringstream req;
    req << method << " " << path << " HTTP/1.1\r\n"
        << "Host: " << host << ":" << port << "\r\n"
        << "Connection: close\r\n"
        << extra_headers;
    if (!body.empty() || method == "POST") req << "Content-Length: " << body.size() << "\r\n";
    req << "\r\n" << body;
    if (!send_all(fd.fd, req.str())) return r;

    std::string raw;
    char buf[4096];
    ssize_t n;
    while ((n = recv(fd.fd, buf, sizeof(buf), 0)) > 0) raw.append(buf, static_cast<size_t>(n));
    auto he = raw.find("\r\n\r\n");
    if (he == std::string::npos) return r;
    std::string hdrs = raw.substr(0, he);
    auto sp = hdrs.find(' ');
    if (sp != std::string::npos) r.status = std::atoi(hdrs.c_str() + sp + 1);
    bool chunked = (to_lower(hdrs).find("transfer-encoding: chunked") != std::string::npos);
    std::string b = raw.substr(he + 4);
    r.body = chunked ? decode_chunked(b) : std::move(b);
    return r;
}

static std::optional<std::string> fetch_jwks() {
    if (!G.oidc_jwks_path.empty()) return read_file(G.oidc_jwks_path);
    {
        std::lock_guard<std::mutex> lk(G.jwks_mu);
        if (!G.cached_jwks.empty() && now_ms() - G.cached_jwks_at < 5000) return G.cached_jwks;
    }
    auto r = http_request("GET", G.oidc_jwks_url, "Accept: application/json\r\n", "");
    if (r.status != 200 || r.body.empty()) return std::nullopt;
    std::lock_guard<std::mutex> lk(G.jwks_mu);
    G.cached_jwks = r.body;
    G.cached_jwks_at = now_ms();
    return r.body;
}

/* ======================== HTTP Server Request/Response ======================== */

struct HttpReq {
    std::string method;
    std::string path;
    std::unordered_map<std::string, std::string> headers;
    std::string body;

    std::string header(const std::string &name) const {
        auto it = headers.find(to_lower(name));
        return it == headers.end() ? "" : it->second;
    }
};

static bool read_http_req(int fd, HttpReq &req) {
    std::string raw;
    char buf[4096];
    size_t he = std::string::npos;
    while (he == std::string::npos) {
        ssize_t n = recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) return false;
        raw.append(buf, static_cast<size_t>(n));
        he = raw.find("\r\n\r\n");
        if (raw.size() > 1024 * 1024) return false;
    }
    std::istringstream iss(raw.substr(0, he));
    std::string line;
    if (!std::getline(iss, line)) return false;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    std::istringstream rl(line);
    rl >> req.method >> req.path;
    auto q = req.path.find('?');
    if (q != std::string::npos) req.path.resize(q);

    size_t cl = 0;
    while (std::getline(iss, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        auto col = line.find(':');
        if (col != std::string::npos) {
            std::string k = to_lower(trim(line.substr(0, col)));
            std::string v = trim(line.substr(col + 1));
            req.headers[k] = v;
            if (k == "content-length") cl = std::stoul(v);
        }
    }
    size_t off = he + 4;
    while (raw.size() - off < cl) {
        ssize_t n = recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) break;
        raw.append(buf, static_cast<size_t>(n));
    }
    size_t avail = raw.size() - off;
    if (cl > 0 && avail > cl) avail = cl;
    req.body = raw.substr(off, avail);
    return true;
}

static void send_http(int fd, int status, const char *text, const char *ctype, std::string_view body) {
    std::ostringstream oss;
    oss << "HTTP/1.1 " << status << " " << text << "\r\n"
        << "Content-Type: " << ctype << "\r\n"
        << "Content-Length: " << body.size() << "\r\n"
        << "Connection: close\r\n\r\n";
    std::string h = oss.str();
    send_all(fd, h);
    if (!body.empty()) send_all(fd, body);
}

static void send_json(int fd, int status, const char *text, std::string_view j) {
    send_http(fd, status, text, "application/json; charset=utf-8", j);
}

static void send_sse(int fd, std::string_view event, std::string_view data) {
    std::string frame;
    frame.reserve(event.size() + data.size() + 20);
    frame += "event: ";
    frame += event;
    frame += "\ndata: ";
    frame += data;
    frame += "\n\n";
    send_all(fd, frame);
}

static dvcr::OidcResult authenticate(const HttpReq &req) {
    if (G.auth_mode == "oidc") {
        std::string auth = req.header("authorization");
        if (auth.size() < 8 || to_lower(auth.substr(0, 7)) != "bearer ") {
            return {false, "", "missing Bearer token"};
        }
        std::string jwt = trim(auth.substr(7));
        auto jwks = fetch_jwks();
        if (!jwks) return {false, "", "unable to fetch JWKS"};
        return dvcr::OidcVerifier::verify_rs256(
            jwt, *jwks, G.oidc_issuer, G.oidc_audience, static_cast<int64_t>(std::time(nullptr)));
    }
    std::string u = req.header("x-forwarded-user");
    return {true, u.empty() ? "anonymous" : u, ""};
}

static bool origin_allowed(const std::string &origin) {
    if (origin.empty()) return true;
    std::string a1 = "http://127.0.0.1:" + std::to_string(G.port);
    std::string a2 = "http://localhost:" + std::to_string(G.port);
    if (origin == a1 || origin == a2) return true;
    std::string env = env_str("ALLOWED_ORIGINS");
    return !env.empty() && env.find(origin) != std::string::npos;
}

/* ======================== Streaming LLM Hop ======================== */

struct AccToolCall {
    std::string id;
    std::string name;
    std::string args;
};

struct LlmHopResult {
    bool ok = false;
    std::string err;
    std::vector<AccToolCall> tool_calls;
    std::string final_template;
    JsonPtr final_slots;
    std::string raw_content;
};

static void process_sse_line(
    const std::string &line,
    int client_fd,
    const std::string &tx_id,
    dvcr::SlotParser &parser,
    LlmHopResult &res) {
    if (line.rfind("data:", 0) != 0) return;
    std::string payload = trim(line.substr(5));
    if (payload.empty() || payload == "[DONE]") return;
    auto ev = parse_json(payload);
    if (!ev) return;
    JsonVal *choices = json_obj_get(ev.get(), "choices");
    if (!choices || choices->type != J_ARR || choices->arr_len == 0) return;
    JsonVal *c0 = choices->arr_items[0];
    JsonVal *delta = json_obj_get(c0, "delta");
    if (!delta || delta->type != J_OBJ) delta = json_obj_get(c0, "message");
    if (!delta || delta->type != J_OBJ) return;

    JsonVal *tcs = json_obj_get(delta, "tool_calls");
    if (tcs && tcs->type == J_ARR) {
        for (size_t i = 0; i < tcs->arr_len; ++i) {
            JsonVal *tc = tcs->arr_items[i];
            JsonVal *iv = json_obj_get(tc, "index");
            size_t idx = (iv && iv->type == J_NUM && iv->num_val >= 0) ? static_cast<size_t>(iv->num_val) : i;
            if (idx >= res.tool_calls.size()) res.tool_calls.resize(idx + 1);
            std::string id = get_str(tc, "id");
            if (!id.empty()) res.tool_calls[idx].id = id;
            JsonVal *fn = json_obj_get(tc, "function");
            if (fn && fn->type == J_OBJ) {
                std::string nm = get_str(fn, "name");
                if (!nm.empty()) res.tool_calls[idx].name = nm;
                res.tool_calls[idx].args += get_str(fn, "arguments");
            }
        }
    }

    std::string content = get_str(delta, "content");
    if (!content.empty()) {
        res.raw_content += content;
        auto pevs = parse_json(parser.push(content));
        if (pevs && pevs->type == J_ARR) {
            for (size_t i = 0; i < pevs->arr_len; ++i) {
                JsonVal *pe = pevs->arr_items[i];
                std::string tp = get_str(pe, "type");
                if (tp == "template") {
                    JsonPtr out(json_new_obj());
                    json_obj_set(out.get(), "tx_id", json_new_str(tx_id.c_str()));
                    json_obj_set(out.get(), "template", json_new_str(get_str(pe, "template").c_str()));
                    send_sse(client_fd, "template-select", to_json(out.get()));
                } else if (tp == "delta") {
                    JsonPtr out(json_new_obj());
                    json_obj_set(out.get(), "tx_id", json_new_str(tx_id.c_str()));
                    json_obj_set(out.get(), "slot", json_new_str(get_str(pe, "slot").c_str()));
                    json_obj_set(out.get(), "chunk", json_new_str(get_str(pe, "delta").c_str()));
                    send_sse(client_fd, "slot-delta", to_json(out.get()));
                }
            }
        }
    }
}

static LlmHopResult call_llm_streaming(
    int client_fd,
    const std::string &tx_id,
    const std::string &req_body,
    const std::vector<std::string> &allowed_tpls) {
    LlmHopResult res;
    std::string host, path;
    int port = 80;
    if (!parse_url(G.llm_base_url + "/chat/completions", host, port, path)) {
        res.err = "invalid LLM_BASE_URL";
        return res;
    }
    FdGuard fd(tcp_connect(host, port));
    if (fd.fd < 0) { res.err = "LLM connection failed"; return res; }

    std::ostringstream req;
    req << "POST " << path << " HTTP/1.1\r\n"
        << "Host: " << host << ":" << port << "\r\n"
        << "Content-Type: application/json\r\n"
        << "Accept: text/event-stream, application/json\r\n"
        << "Connection: close\r\n"
        << "Content-Length: " << req_body.size() << "\r\n";
    if (!G.llm_api_key.empty()) req << "Authorization: Bearer " << G.llm_api_key << "\r\n";
    req << "\r\n" << req_body;
    if (!send_all(fd.fd, req.str())) { res.err = "LLM send failed"; return res; }

    std::string hdr_buf;
    char tmp[4096];
    size_t he = std::string::npos;
    while (he == std::string::npos) {
        ssize_t n = recv(fd.fd, tmp, sizeof(tmp), 0);
        if (n <= 0) { res.err = "LLM closed before headers"; return res; }
        hdr_buf.append(tmp, static_cast<size_t>(n));
        he = hdr_buf.find("\r\n\r\n");
    }
    std::string hdrs = hdr_buf.substr(0, he);
    auto sp = hdrs.find(' ');
    int status = (sp != std::string::npos) ? std::atoi(hdrs.c_str() + sp + 1) : 0;
    if (status != 200) { res.err = "LLM HTTP error " + std::to_string(status); return res; }

    std::string lh = to_lower(hdrs);
    bool is_chunked = (lh.find("transfer-encoding: chunked") != std::string::npos);
    bool is_sse = (lh.find("text/event-stream") != std::string::npos);
    std::string body_in = hdr_buf.substr(he + 4);

    dvcr::SlotParser parser(allowed_tpls);
    if (!is_sse) {
        ssize_t n;
        while ((n = recv(fd.fd, tmp, sizeof(tmp), 0)) > 0) body_in.append(tmp, static_cast<size_t>(n));
        std::string payload = is_chunked ? decode_chunked(body_in) : body_in;
        process_sse_line("data: " + payload, client_fd, tx_id, parser, res);
    } else {
        std::string line_buf;
        size_t chunk_rem = 0;
        bool reading_sz = is_chunked;
        bool chunk_eof = false;
        for (;;) {
            if (!is_chunked) {
                line_buf += body_in;
                body_in.clear();
            } else {
                size_t pos = 0;
                while (pos < body_in.size() && !chunk_eof) {
                    if (reading_sz) {
                        auto crlf = body_in.find("\r\n", pos);
                        if (crlf == std::string::npos) break;
                        if (crlf == pos) { pos += 2; continue; }
                        chunk_rem = std::stoul(body_in.substr(pos, crlf - pos), nullptr, 16);
                        pos = crlf + 2;
                        if (chunk_rem == 0) { chunk_eof = true; break; }
                        reading_sz = false;
                    } else {
                        size_t take = std::min(body_in.size() - pos, chunk_rem);
                        line_buf.append(body_in, pos, take);
                        pos += take;
                        chunk_rem -= take;
                        if (chunk_rem == 0) reading_sz = true;
                    }
                }
                if (pos > 0) body_in.erase(0, pos);
            }
            size_t nl;
            while ((nl = line_buf.find('\n')) != std::string::npos) {
                std::string l = line_buf.substr(0, nl);
                if (!l.empty() && l.back() == '\r') l.pop_back();
                line_buf.erase(0, nl + 1);
                process_sse_line(l, client_fd, tx_id, parser, res);
            }
            if (chunk_eof) break;
            ssize_t n = recv(fd.fd, tmp, sizeof(tmp), 0);
            if (n <= 0) break;
            body_in.append(tmp, static_cast<size_t>(n));
        }
        if (!line_buf.empty()) process_sse_line(line_buf, client_fd, tx_id, parser, res);
    }

    if (!res.tool_calls.empty()) {
        res.ok = true;
    } else {
        auto fin = parse_json(parser.finalize());
        JsonVal *okv = fin ? json_obj_get(fin.get(), "ok") : nullptr;
        if (okv && okv->type == J_BOOL && okv->bool_val) {
            res.ok = true;
            res.final_template = get_str(fin.get(), "template");
            res.final_slots.reset(json_clone(json_obj_get(fin.get(), "slots")));
        } else {
            res.err = fin ? get_str(fin.get(), "reason", "slot finalize failed") : "slot finalize failed";
        }
    }
    return res;
}

/* ======================== Handlers ======================== */

static std::optional<CprocSpec> load_cproc(const std::string &name) {
    if (name.empty() || name.find("..") != std::string::npos || name.find('/') != std::string::npos)
        return std::nullopt;
    fs::path direct = fs::path(G.cprocs_dir) / (name + ".cproc");
    if (fs::exists(direct)) return parse_cproc_file(direct, name);
    return std::nullopt;
}

static void handle_decision(int fd, const HttpReq &req, const std::string &url_tx_id) {
    if (!origin_allowed(req.header("origin"))) {
        send_json(fd, 403, "Forbidden", R"({"error":"forbidden origin"})");
        return;
    }
    auto auth = authenticate(req);
    if (!auth.ok) {
        JsonPtr e(json_new_obj());
        json_obj_set(e.get(), "error", json_new_str(auth.error.c_str()));
        send_json(fd, 401, "Unauthorized", to_json(e.get()));
        return;
    }
    auto body = parse_json(req.body.empty() ? "{}" : req.body);
    if (!body || body->type != J_OBJ) {
        send_json(fd, 400, "Bad Request", R"({"error":"invalid JSON"})");
        return;
    }

    std::string tx_id = !url_tx_id.empty() ? url_tx_id : get_str(body.get(), "tx_id", get_str(body.get(), "txId"));
    std::string call_id = get_str(body.get(), "call_id", get_str(body.get(), "callId"));
    std::string decision = get_str(body.get(), "decision");
    std::string token = get_str(body.get(), "approval_token", get_str(body.get(), "approvalToken"));
    bool approved = (decision == "approve" || decision == "approved");

    std::shared_ptr<PendingApproval> pa;
    {
        std::lock_guard<std::mutex> lk(G.approvals_mu);
        auto it = G.approvals.find(tx_id + ":" + call_id);
        if (it != G.approvals.end()) pa = it->second;
    }
    if (!pa) {
        send_json(fd, 404, "Not Found", R"({"error":"pending approval not found"})");
        return;
    }

    if (approved) {
        if (pa->actor != auth.actor) {
            send_json(fd, 403, "Forbidden", R"({"error":"actor mismatch"})");
            return;
        }
        dvcr::ApprovalSigner signer(G.approval_secret);
        if (!signer.verify(token, pa->tx_id, pa->call_id, pa->tool, pa->args_json, auth.actor, pa->expires_at, now_ms())) {
            send_json(fd, 403, "Forbidden", R"({"error":"invalid or expired approval token"})");
            return;
        }
    }

    {
        std::lock_guard<std::mutex> lk(pa->mu);
        pa->resolved = true;
        pa->approved = approved;
    }
    pa->cv.notify_one();
    send_json(fd, 200, "OK", approved ? R"({"ok":true,"status":"approved"})" : R"({"ok":true,"status":"denied"})");
}

static void handle_cproc(int fd, const HttpReq &req, const std::string &name) {
    auto auth = authenticate(req);
    if (!auth.ok) {
        JsonPtr e(json_new_obj());
        json_obj_set(e.get(), "error", json_new_str(auth.error.c_str()));
        send_json(fd, 401, "Unauthorized", to_json(e.get()));
        return;
    }
    auto spec = load_cproc(name);
    if (!spec) {
        send_json(fd, 404, "Not Found", R"({"error":"cproc not found"})");
        return;
    }
    auto body = parse_json(req.body.empty() ? "{}" : req.body);
    if (!body || body->type != J_OBJ) {
        send_json(fd, 400, "Bad Request", R"({"error":"invalid JSON"})");
        return;
    }

    /* 5-Rule DLP Redaction via libdvcr BEFORE LLM */
    JsonPtr bundle(json_new_obj());
    if (auto *iv = json_obj_get(body.get(), "intent")) json_obj_set(bundle.get(), "intent", json_clone(iv));
    if (auto *inv = json_obj_get(body.get(), "inputs")) json_obj_set(bundle.get(), "inputs", json_clone(inv));
    if (auto *cv = json_obj_get(body.get(), "context")) json_obj_set(bundle.get(), "context", json_clone(cv));

    auto dlp_res = parse_json(dvcr::DlpRedactor::redact_with_policy(to_json(bundle.get()), spec->dlp_policy_json));
    JsonVal *safe_bundle = dlp_res ? json_obj_get(dlp_res.get(), "redacted") : nullptr;
    std::string user_msg;
    if (safe_bundle) {
        std::string si = get_str(safe_bundle, "intent");
        if (!si.empty()) user_msg = si;
        else if (auto *sin = json_obj_get(safe_bundle, "inputs")) user_msg = to_json(sin);
        if (auto *sc = json_obj_get(safe_bundle, "context")) user_msg += "\n\nContext:\n" + to_json(sc);
    }

    std::string mem_mode = get_str(body.get(), "memory");
    std::string session_id = get_str(body.get(), "session_id", get_str(body.get(), "sessionId"));
    bool use_session = (mem_mode == "session" && !session_id.empty());

    std::vector<std::string> allowed_tpls = spec->allowed_templates;
    if (auto *rt = json_obj_get(body.get(), "templates"); rt && rt->type == J_ARR && rt->arr_len > 0) {
        allowed_tpls.clear();
        for (size_t i = 0; i < rt->arr_len; ++i)
            if (rt->arr_items[i]->type == J_STR) allowed_tpls.emplace_back(rt->arr_items[i]->str_val);
    }

    std::string tx_id = get_str(body.get(), "tx_id", get_str(body.get(), "txId"));
    if (tx_id.empty()) tx_id = "tx-cpp-" + std::to_string(now_ms()) + "-" + std::to_string(++G.tx_seq);

    send_all(fd,
        "HTTP/1.1 200 OK\r\n"
        "Content-Type: text/event-stream; charset=utf-8\r\n"
        "Cache-Control: no-cache\r\n"
        "Connection: close\r\n\r\n");

    {
        JsonPtr ts(json_new_obj());
        json_obj_set(ts.get(), "tx_id", json_new_str(tx_id.c_str()));
        json_obj_set(ts.get(), "cproc", json_new_str(spec->name.c_str()));
        json_obj_set(ts.get(), "actor", json_new_str(auth.actor.c_str()));
        send_sse(fd, "tx-start", to_json(ts.get()));
    }

    JsonPtr messages(json_new_arr());
    {
        JsonVal *sm = json_new_obj();
        json_obj_set(sm, "role", json_new_str("system"));
        json_obj_set(sm, "content", json_new_str(spec->system_prompt.c_str()));
        json_arr_push(messages.get(), sm);
    }
    if (use_session) {
        std::lock_guard<std::mutex> lk(G.sessions_mu);
        for (const auto &turn : G.sessions[session_id]) {
            JsonVal *um = json_new_obj();
            json_obj_set(um, "role", json_new_str("user"));
            json_obj_set(um, "content", json_new_str(turn.user_msg.c_str()));
            json_arr_push(messages.get(), um);
            JsonVal *am = json_new_obj();
            json_obj_set(am, "role", json_new_str("assistant"));
            json_obj_set(am, "content", json_new_str(turn.assistant_msg.c_str()));
            json_arr_push(messages.get(), am);
        }
    }
    {
        JsonVal *um = json_new_obj();
        json_obj_set(um, "role", json_new_str("user"));
        json_obj_set(um, "content", json_new_str(user_msg.c_str()));
        json_arr_push(messages.get(), um);
    }

    JsonPtr tools_arr;
    if (!spec->tools.empty()) {
        tools_arr.reset(json_new_arr());
        for (const auto &tl : spec->tools) {
            JsonVal *t = json_new_obj();
            json_obj_set(t, "type", json_new_str("function"));
            JsonVal *fn = json_new_obj();
            json_obj_set(fn, "name", json_new_str(tl.name.c_str()));
            json_obj_set(fn, "description", json_new_str(tl.description.c_str()));
            JsonVal *p = json_parse(tl.parameters_json.c_str());
            json_obj_set(fn, "parameters", p ? p : json_new_obj());
            json_obj_set(t, "function", fn);
            json_arr_push(tools_arr.get(), t);
        }
    }

    bool write_committed = false;
    JsonPtr executed_calls(json_new_arr());
    int repair_hops = 0;

    for (int hop = 0; hop < 6; ++hop) {
        JsonPtr lreq(json_new_obj());
        json_obj_set(lreq.get(), "model", json_new_str(G.llm_model.c_str()));
        json_obj_set(lreq.get(), "stream", json_new_bool(1));
        json_obj_set(lreq.get(), "messages", json_clone(messages.get()));
        if (tools_arr) json_obj_set(lreq.get(), "tools", json_clone(tools_arr.get()));

        auto hr = call_llm_streaming(fd, tx_id, to_json(lreq.get()), allowed_tpls);
        if (!hr.ok) {
            JsonPtr ev(json_new_obj());
            json_obj_set(ev.get(), "tx_id", json_new_str(tx_id.c_str()));
            json_obj_set(ev.get(), "reason", json_new_str(hr.err.c_str()));
            json_obj_set(ev.get(), "mutated", json_new_bool(write_committed ? 1 : 0));
            json_obj_set(ev.get(), "executed_calls", json_clone(executed_calls.get()));
            send_sse(fd, write_committed ? "partial-commit" : "rollback", to_json(ev.get()));
            return;
        }

        if (!hr.tool_calls.empty()) {
            JsonVal *am = json_new_obj();
            json_obj_set(am, "role", json_new_str("assistant"));
            json_obj_set(am, "content", json_new_null());
            JsonVal *tca = json_new_arr();
            for (const auto &tc : hr.tool_calls) {
                JsonVal *jtc = json_new_obj();
                json_obj_set(jtc, "id", json_new_str(tc.id.empty() ? "call_1" : tc.id.c_str()));
                json_obj_set(jtc, "type", json_new_str("function"));
                JsonVal *fn = json_new_obj();
                json_obj_set(fn, "name", json_new_str(tc.name.c_str()));
                json_obj_set(fn, "arguments", json_new_str(tc.args.empty() ? "{}" : tc.args.c_str()));
                json_obj_set(jtc, "function", fn);
                json_arr_push(tca, jtc);
            }
            json_obj_set(am, "tool_calls", tca);
            json_arr_push(messages.get(), am);

            for (const auto &tc : hr.tool_calls) {
                std::string cid = tc.id.empty() ? "call_1" : tc.id;
                std::string args_raw = tc.args.empty() ? "{}" : tc.args;
                const ToolSpec *tool = nullptr;
                for (const auto &cand : spec->tools)
                    if (cand.name == tc.name) { tool = &cand; break; }
                if (!tool) {
                    JsonPtr rb(json_new_obj());
                    json_obj_set(rb.get(), "tx_id", json_new_str(tx_id.c_str()));
                    json_obj_set(rb.get(), "reason", json_new_str("unknown tool"));
                    json_obj_set(rb.get(), "mutated", json_new_bool(write_committed ? 1 : 0));
                    send_sse(fd, write_committed ? "partial-commit" : "rollback", to_json(rb.get()));
                    return;
                }

                /* Deterministic Schema Pre-Validation + 1-Hop Repair */
                if (auto val_errs = dvcr::ToolValidator::validate(args_raw, tool->parameters_json)) {
                    if (repair_hops < 1) {
                        ++repair_hops;
                        JsonVal *tm = json_new_obj();
                        json_obj_set(tm, "role", json_new_str("tool"));
                        json_obj_set(tm, "tool_call_id", json_new_str(cid.c_str()));
                        std::string content = R"({"validation_errors":)" + *val_errs + R"(,"instruction":"Fix arguments and retry."})";
                        json_obj_set(tm, "content", json_new_str(content.c_str()));
                        json_arr_push(messages.get(), tm);
                        continue;
                    }
                    JsonPtr rb(json_new_obj());
                    json_obj_set(rb.get(), "tx_id", json_new_str(tx_id.c_str()));
                    json_obj_set(rb.get(), "reason", json_new_str("tool schema validation failed"));
                    json_obj_set(rb.get(), "mutated", json_new_bool(write_committed ? 1 : 0));
                    send_sse(fd, write_committed ? "partial-commit" : "rollback", to_json(rb.get()));
                    return;
                }

                /* Cryptographic HITL Gate */
                std::string approved_by;
                if (tool->effect == "write") {
                    int64_t exp_at = now_ms() + 300000LL;
                    dvcr::ApprovalSigner signer(G.approval_secret);
                    std::string args_sha = dvcr::hash_args(args_raw);
                    std::string tok = signer.sign(tx_id, cid, tool->name, args_raw, auth.actor, exp_at);

                    auto pa = std::make_shared<PendingApproval>();
                    pa->tx_id = tx_id;
                    pa->call_id = cid;
                    pa->tool = tool->name;
                    pa->args_json = args_raw;
                    pa->actor = auth.actor;
                    pa->expires_at = exp_at;

                    std::string key = tx_id + ":" + cid;
                    {
                        std::lock_guard<std::mutex> lk(G.approvals_mu);
                        G.approvals[key] = pa;
                    }

                    JsonPtr ae(json_new_obj());
                    json_obj_set(ae.get(), "tx_id", json_new_str(tx_id.c_str()));
                    json_obj_set(ae.get(), "call_id", json_new_str(cid.c_str()));
                    json_obj_set(ae.get(), "tool", json_new_str(tool->name.c_str()));
                    JsonVal *ap = json_parse(args_raw.c_str());
                    json_obj_set(ae.get(), "args", ap ? ap : json_new_obj());
                    json_obj_set(ae.get(), "args_sha256", json_new_str(args_sha.c_str()));
                    json_obj_set(ae.get(), "actor", json_new_str(auth.actor.c_str()));
                    json_obj_set(ae.get(), "expires_at", json_new_int(exp_at));
                    json_obj_set(ae.get(), "approval_token", json_new_str(tok.c_str()));
                    send_sse(fd, "approval-required", to_json(ae.get()));

                    bool was_approved = false;
                    {
                        std::unique_lock<std::mutex> lk(pa->mu);
                        pa->cv.wait_for(lk, std::chrono::seconds(60), [&] { return pa->resolved; });
                        was_approved = pa->resolved && pa->approved;
                    }
                    {
                        std::lock_guard<std::mutex> lk(G.approvals_mu);
                        G.approvals.erase(key);
                    }
                    if (!was_approved) {
                        JsonPtr rb(json_new_obj());
                        json_obj_set(rb.get(), "tx_id", json_new_str(tx_id.c_str()));
                        json_obj_set(rb.get(), "reason", json_new_str("user_denied"));
                        json_obj_set(rb.get(), "mutated", json_new_bool(write_committed ? 1 : 0));
                        json_obj_set(rb.get(), "executed_calls", json_clone(executed_calls.get()));
                        send_sse(fd, write_committed ? "partial-commit" : "rollback", to_json(rb.get()));
                        return;
                    }
                    approved_by = auth.actor;
                }

                /* Execute Tool (HTTP or MCP JSON-RPC 2.0) */
                std::string idem_key = tx_id + ":" + cid;
                HttpResp tr;
                if (tool->transport == "mcp") {
                    JsonPtr rpc(json_new_obj());
                    json_obj_set(rpc.get(), "jsonrpc", json_new_str("2.0"));
                    json_obj_set(rpc.get(), "id", json_new_int(1));
                    json_obj_set(rpc.get(), "method", json_new_str("tools/call"));
                    JsonVal *params = json_new_obj();
                    json_obj_set(params, "name", json_new_str(tool->mcp_tool.empty() ? tool->name.c_str() : tool->mcp_tool.c_str()));
                    JsonVal *av = json_parse(args_raw.c_str());
                    json_obj_set(params, "arguments", av ? av : json_new_obj());
                    JsonVal *meta = json_new_obj();
                    json_obj_set(meta, "idempotencyKey", json_new_str(idem_key.c_str()));
                    json_obj_set(meta, "txId", json_new_str(tx_id.c_str()));
                    json_obj_set(meta, "actor", json_new_str(auth.actor.c_str()));
                    json_obj_set(params, "_meta", meta);
                    json_obj_set(rpc.get(), "params", params);
                    std::string hdrs = "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n"
                                       "X-Idempotency-Key: " + idem_key + "\r\nX-AHTML-Actor: " + auth.actor + "\r\n";
                    if (!approved_by.empty()) hdrs += "X-AHTML-Approved-By: " + approved_by + "\r\n";
                    tr = http_request("POST", tool->endpoint, hdrs, to_json(rpc.get()));
                } else {
                    std::string hdrs = "Content-Type: application/json\r\nAccept: application/json\r\n"
                                       "X-Idempotency-Key: " + idem_key + "\r\nX-AHTML-Actor: " + auth.actor + "\r\n";
                    if (!approved_by.empty()) hdrs += "X-AHTML-Approved-By: " + approved_by + "\r\n";
                    tr = http_request("POST", tool->endpoint, hdrs, args_raw);
                }

                bool tok_ok = (tr.status >= 200 && tr.status < 300);
                if (tok_ok && tool->effect == "write") {
                    write_committed = true;
                    JsonVal *ec = json_new_obj();
                    json_obj_set(ec, "call_id", json_new_str(cid.c_str()));
                    json_obj_set(ec, "tool", json_new_str(tool->name.c_str()));
                    json_arr_push(executed_calls.get(), ec);
                }

                JsonVal *tm = json_new_obj();
                json_obj_set(tm, "role", json_new_str("tool"));
                json_obj_set(tm, "tool_call_id", json_new_str(cid.c_str()));
                json_obj_set(tm, "content", json_new_str(tr.body.empty() ? "{}" : tr.body.c_str()));
                json_arr_push(messages.get(), tm);
            }
            continue;
        }

        /* Commit! */
        if (use_session) {
            std::lock_guard<std::mutex> lk(G.sessions_mu);
            G.sessions[session_id].push_back({user_msg, hr.raw_content});
        }
        JsonPtr cm(json_new_obj());
        json_obj_set(cm.get(), "tx_id", json_new_str(tx_id.c_str()));
        json_obj_set(cm.get(), "template", json_new_str(hr.final_template.c_str()));
        json_obj_set(cm.get(), "slots", json_clone(hr.final_slots.get()));
        json_obj_set(cm.get(), "mutated", json_new_bool(write_committed ? 1 : 0));
        json_obj_set(cm.get(), "executed_calls", json_clone(executed_calls.get()));
        send_sse(fd, "commit", to_json(cm.get()));
        return;
    }
}

static void handle_client(int cfd) {
    FdGuard guard(cfd);
    HttpReq req;
    if (!read_http_req(cfd, req)) return;

    if (req.method == "GET" && req.path == "/health") {
        JsonPtr h(json_new_obj());
        json_obj_set(h.get(), "status", json_new_str("ok"));
        json_obj_set(h.get(), "ok", json_new_bool(1));
        json_obj_set(h.get(), "runtime", json_new_str("cpp"));
        json_obj_set(h.get(), "rfc", json_new_str("0001-v0.4"));
        JsonVal *procs = json_new_arr();
        if (fs::exists(G.cprocs_dir)) {
            for (const auto &entry : fs::directory_iterator(G.cprocs_dir)) {
                if (entry.path().extension() == ".cproc") {
                    json_arr_push(procs, json_new_str(entry.path().stem().string().c_str()));
                }
            }
        }
        json_obj_set(h.get(), "procedures", procs);
        send_json(cfd, 200, "OK", to_json(h.get()));
    } else if (req.method == "GET" && req.path == "/RFC-0001.txt") {
        if (auto txt = read_file(fs::path(G.docs_dir) / "RFC-0001.txt")) {
            send_http(cfd, 200, "OK", "text/plain; charset=utf-8", *txt);
        } else {
            send_json(cfd, 404, "Not Found", R"({"error":"RFC-0001.txt not found"})");
        }
    } else if (req.method == "GET" && req.path == "/spec") {
        constexpr std::string_view html =
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>RFC-0001 — A-HTML &amp; DVCR v0.4</title></head>"
            "<body><h1>RFC-0001 v0.4 — A-HTML &amp; DVCR (C++20)</h1><p><a href=\"/RFC-0001.txt\">Download RFC-0001.txt</a></p></body></html>";
        send_http(cfd, 200, "OK", "text/html; charset=utf-8", html);
    } else if (req.method == "POST" && req.path == "/cproc/approve") {
        handle_decision(cfd, req, "");
    } else if (req.method == "POST" && req.path.rfind("/cproc/tx/", 0) == 0 && req.path.ends_with("/decision")) {
        std::string tx = req.path.substr(10, req.path.size() - 10 - 9);
        handle_decision(cfd, req, tx);
    } else if (req.method == "POST" && req.path.rfind("/cproc/", 0) == 0) {
        handle_cproc(cfd, req, req.path.substr(7));
    } else {
        send_json(cfd, 404, "Not Found", R"({"error":"not found"})");
    }
}

/* ======================== Built-in C++20 Vector Test Runner ======================== */

static int run_vectors(const fs::path &dir) {
    int failed = 0;

    // 1. slot-parser.json
    {
        auto doc = parse_json(*read_file(dir / "slot-parser.json"));
        JsonVal *cases = json_obj_get(doc.get(), "cases");
        int f = 0;
        for (size_t i = 0; i < cases->arr_len; ++i) {
            JsonVal *c = cases->arr_items[i];
            std::vector<std::string> tpls, slots;
            if (auto *at = json_obj_get(c, "allowed_templates"))
                for (size_t k = 0; k < at->arr_len; ++k) tpls.emplace_back(at->arr_items[k]->str_val);
            if (auto *as = json_obj_get(c, "allowed_slots"))
                for (size_t k = 0; k < as->arr_len; ++k) slots.emplace_back(as->arr_items[k]->str_val);
            dvcr::SlotParser sp(tpls, slots);
            JsonVal *chunks = json_obj_get(c, "chunks");
            for (size_t k = 0; k < chunks->arr_len; ++k) {
                sp.push(std::string_view(chunks->arr_items[k]->str_val, chunks->arr_items[k]->str_len));
            }
            auto fin = parse_json(sp.finalize());
            bool exp_ok = !(json_obj_get(c, "expect_error")->bool_val);
            bool got_ok = json_obj_get(fin.get(), "ok")->bool_val != 0;
            if (got_ok != exp_ok) { f++; continue; }
            if (exp_ok) {
                if (get_str(fin.get(), "template") != get_str(c, "expect_template") ||
                    to_json(json_obj_get(fin.get(), "slots"), true) != to_json(json_obj_get(c, "expect_slots"), true)) {
                    f++;
                }
            }
        }
        failed += f;
        if (!f) std::cout << "  ✓ slot-parser.json\n";
    }

    // 2. dlp.json
    {
        auto doc = parse_json(*read_file(dir / "dlp.json"));
        JsonVal *cases = json_obj_get(doc.get(), "cases");
        int f = 0;
        for (size_t i = 0; i < cases->arr_len; ++i) {
            JsonVal *c = cases->arr_items[i];
            auto res = parse_json(dvcr::DlpRedactor::redact_with_policy(
                to_json(json_obj_get(c, "input")), to_json(json_obj_get(c, "policy"))));
            if (to_json(json_obj_get(res.get(), "redacted"), true) != to_json(json_obj_get(c, "expect_redacted"), true) ||
                to_json(json_obj_get(res.get(), "hits"), true) != to_json(json_obj_get(c, "expect_hits"), true)) {
                f++;
            }
        }
        failed += f;
        if (!f) std::cout << "  ✓ dlp.json\n";
    }

    // 3. approval-hmac.json
    {
        auto doc = parse_json(*read_file(dir / "approval-hmac.json"));
        int f = 0;
        std::string secret = get_str(doc.get(), "secret");
        std::string args_s = to_json(json_obj_get(doc.get(), "args"));
        if (dvcr::canonical_json(args_s) != get_str(doc.get(), "expect_canonical_json")) f++;
        if (dvcr::hash_args(args_s) != get_str(doc.get(), "expect_args_sha256")) f++;
        JsonVal *ctx = json_obj_get(doc.get(), "context");
        dvcr::ApprovalSigner signer(secret);
        std::string tok = signer.sign(
            get_str(ctx, "txId"), get_str(ctx, "callId"), get_str(ctx, "tool"),
            args_s, get_str(ctx, "actor"), json_obj_get(ctx, "expiresAt")->int_val);
        if (tok != get_str(doc.get(), "expect_approval_token")) f++;
        JsonVal *vc = json_obj_get(doc.get(), "verify_cases");
        for (size_t i = 0; i < vc->arr_len; ++i) {
            JsonVal *c = vc->arr_items[i];
            JsonVal *ov = json_obj_get(c, "override");
            std::string a = get_str(ov, "actor", get_str(ctx, "actor"));
            std::string t = get_str(ov, "token", tok);
            std::string aj = json_obj_get(ov, "argsHash") ? R"({"tampered":true})" : args_s;
            bool ok = signer.verify(t, get_str(ctx, "txId"), get_str(ctx, "callId"),
                get_str(ctx, "tool"), aj, a, json_obj_get(ctx, "expiresAt")->int_val,
                json_obj_get(c, "now_ms")->int_val);
            if (ok != (json_obj_get(c, "expect_ok")->bool_val != 0)) f++;
        }
        failed += f;
        if (!f) std::cout << "  ✓ approval-hmac.json\n";
    }

    // 4. tool-validator.json
    {
        auto doc = parse_json(*read_file(dir / "tool-validator.json"));
        std::string schema_s = to_json(json_obj_get(doc.get(), "schema"));
        JsonVal *cases = json_obj_get(doc.get(), "cases");
        int f = 0;
        for (size_t i = 0; i < cases->arr_len; ++i) {
            JsonVal *c = cases->arr_items[i];
            auto err = dvcr::ToolValidator::validate(to_json(json_obj_get(c, "args")), schema_s);
            if ((!err.has_value()) != (json_obj_get(c, "expect_ok")->bool_val != 0)) f++;
        }
        failed += f;
        if (!f) std::cout << "  ✓ tool-validator.json\n";
    }

    if (failed == 0) {
        std::cout << "PASS: 4/4 shared DVCR conformance JSON vectors passed in dvcr-cpp (C++20 RAII + libdvcr)!\n";
        return 0;
    }
    return 1;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    for (int i = 1; i < argc; ++i) {
        if (std::string_view(argv[i]) == "--test-vectors" && i + 1 < argc) {
            return run_vectors(argv[i + 1]);
        }
    }

    G.host = env_str("HOST", "127.0.0.1");
    G.port = std::stoi(env_str("PORT", "3000"));
    G.llm_base_url = env_str("LLM_BASE_URL", "http://127.0.0.1:9931/v1");
    G.llm_model = env_str("LLM_MODEL", "local-model");
    G.llm_api_key = env_str("LLM_API_KEY");
    G.cprocs_dir = env_str("CPROCS_DIR", "./cprocs");
    G.docs_dir = env_str("DOCS_DIR", "./docs");
    G.approval_secret = env_str("APPROVAL_HMAC_SECRET", env_str("APPROVAL_SECRET", "dev-secret-change-me"));
    G.auth_mode = env_str("AUTH_MODE", "header");
    G.oidc_jwks_url = env_str("OIDC_JWKS_URL");
    G.oidc_jwks_path = env_str("OIDC_JWKS_PATH");
    G.oidc_issuer = env_str("OIDC_ISSUER");
    G.oidc_audience = env_str("OIDC_AUDIENCE");

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { std::perror("socket"); return 1; }
    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(G.port));
    inet_pton(AF_INET, G.host.c_str(), &addr.sin_addr);

    if (bind(srv, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) < 0) {
        std::perror("bind");
        close(srv);
        return 1;
    }
    if (listen(srv, 64) < 0) {
        std::perror("listen");
        close(srv);
        return 1;
    }

    std::cout << "dvcr-cpp (C++20 / RFC-0001 v0.4) listening on http://" << G.host << ":" << G.port << std::endl;

    for (;;) {
        int cfd = accept(srv, nullptr, nullptr);
        if (cfd < 0) continue;
        std::thread(handle_client, cfd).detach();
    }
}
