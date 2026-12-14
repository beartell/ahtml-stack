use crate::json::Value;
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone)]
pub struct DlpPolicy {
    pub enabled: bool,
    pub rules: Vec<String>,
}

impl Default for DlpPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            rules: vec!["secret_token".into(), "credit_card".into(), "tr_tckn".into()],
        }
    }
}

pub fn is_valid_tckn(digits: &str) -> bool {
    let b = digits.as_bytes();
    if b.len() != 11 || b[0] == b'0' || !b.iter().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let d: Vec<i32> = b.iter().map(|c| (c - b'0') as i32).collect();
    let odd = d[0] + d[2] + d[4] + d[6] + d[8];
    let even = d[1] + d[3] + d[5] + d[7];
    let d10 = ((odd * 7 - even) % 10 + 10) % 10;
    if d[9] != d10 {
        return false;
    }
    let sum10: i32 = d[..10].iter().sum();
    d[10] == sum10 % 10
}

pub fn is_valid_luhn(raw: &str) -> bool {
    let digits: Vec<u32> = raw.bytes().filter(|b| b.is_ascii_digit()).map(|b| (b - b'0') as u32).collect();
    if digits.len() < 13 || digits.len() > 19 {
        return false;
    }
    let mut sum = 0u32;
    let mut dbl = false;
    for &d in digits.iter().rev() {
        let mut n = d;
        if dbl {
            n *= 2;
            if n > 9 { n -= 9; }
        }
        sum += n;
        dbl = !dbl;
    }
    sum % 10 == 0
}

fn inc(hits: &mut BTreeMap<String, i64>, rule: &str) {
    *hits.entry(rule.to_string()).or_insert(0) += 1;
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_b64url(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn redact_secrets(input: &str, hits: &mut BTreeMap<String, i64>) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;

    while i < n {
        let word_start = i == 0 || !is_word(bytes[i - 1]);

        // 1. 3-part JWT (eyJ...)
        if word_start && bytes[i..].starts_with(b"eyJ") {
            let mut j = i;
            while j < n && is_b64url(bytes[j]) { j += 1; }
            let p1 = j - i;
            if p1 >= 9 && j < n && bytes[j] == b'.' {
                let s2 = j + 1;
                let mut k = s2;
                while k < n && is_b64url(bytes[k]) { k += 1; }
                let p2 = k - s2;
                if p2 >= 6 && k < n && bytes[k] == b'.' {
                    let s3 = k + 1;
                    let mut m = s3;
                    while m < n && is_b64url(bytes[m]) { m += 1; }
                    let p3 = m - s3;
                    if p3 >= 6 && (m == n || !is_word(bytes[m])) {
                        inc(hits, "secret_token");
                        out.push_str("[REDACTED:SECRET]");
                        i = m;
                        continue;
                    }
                }
            }
        }

        // 2. Bearer <token>
        if word_start && i + 7 <= n && bytes[i..i + 6].eq_ignore_ascii_case(b"Bearer") && bytes[i + 6].is_ascii_whitespace() {
            let mut j = i + 6;
            while j < n && bytes[j].is_ascii_whitespace() { j += 1; }
            let tok_start = j;
            while j < n && is_token_char(bytes[j]) { j += 1; }
            if j - tok_start >= 12 {
                inc(hits, "secret_token");
                out.push_str("[REDACTED:SECRET]");
                i = j;
                continue;
            }
        }

        // 3. API keys: sk-..., sk_live_..., sk_test_..., ghp_..., glpat-...
        if word_start {
            let matched_end = if bytes[i..].starts_with(b"sk-") {
                let mut j = i + 3;
                while j < n && is_b64url(bytes[j]) { j += 1; }
                if j - (i + 3) >= 12 && (j == n || !is_word(bytes[j])) { Some(j) } else { None }
            } else if bytes[i..].starts_with(b"sk_live_") || bytes[i..].starts_with(b"sk_test_") {
                let mut j = i + 8;
                while j < n && is_b64url(bytes[j]) { j += 1; }
                if j - (i + 8) >= 8 && (j == n || !is_word(bytes[j])) { Some(j) } else { None }
            } else if bytes[i..].starts_with(b"ghp_") {
                let mut j = i + 4;
                while j < n && bytes[j].is_ascii_alphanumeric() { j += 1; }
                if j - (i + 4) >= 16 && (j == n || !is_word(bytes[j])) { Some(j) } else { None }
            } else if bytes[i..].starts_with(b"glpat-") {
                let mut j = i + 6;
                while j < n && is_b64url(bytes[j]) { j += 1; }
                if j - (i + 6) >= 12 && (j == n || !is_word(bytes[j])) { Some(j) } else { None }
            } else {
                None
            };
            if let Some(end) = matched_end {
                inc(hits, "secret_token");
                out.push_str("[REDACTED:SECRET]");
                i = end;
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_iban(input: &str, hits: &mut BTreeMap<String, i64>) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    while i < n {
        let word_start = i == 0 || !is_word(bytes[i - 1]);
        if word_start && i + 2 <= n && bytes[i..i + 2].eq_ignore_ascii_case(b"TR") {
            let mut j = i + 2;
            let mut digits = 0;
            while j < n && digits < 24 {
                if bytes[j].is_ascii_whitespace() {
                    j += 1;
                } else if bytes[j].is_ascii_digit() {
                    digits += 1;
                    j += 1;
                } else {
                    break;
                }
            }
            if digits == 24 && (j == n || !is_word(bytes[j])) {
                inc(hits, "iban");
                out.push_str("[REDACTED:IBAN]");
                i = j;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_cards(input: &str, hits: &mut BTreeMap<String, i64>) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    while i < n {
        let prev_digit = i > 0 && bytes[i - 1].is_ascii_digit();
        if !prev_digit && bytes[i].is_ascii_digit() {
            let mut j = i;
            let mut digit_cnt = 0;
            let mut last_digit_end = i;
            while j < n {
                if bytes[j].is_ascii_digit() {
                    digit_cnt += 1;
                    j += 1;
                    last_digit_end = j;
                } else if (bytes[j] == b' ' || bytes[j] == b'-') && j + 1 < n && bytes[j + 1].is_ascii_digit() {
                    j += 1;
                } else {
                    break;
                }
            }
            let next_digit = last_digit_end < n && bytes[last_digit_end].is_ascii_digit();
            if !next_digit && (13..=19).contains(&digit_cnt) && is_valid_luhn(&input[i..last_digit_end]) {
                inc(hits, "credit_card");
                out.push_str("[REDACTED:CARD]");
                i = last_digit_end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_tckn(input: &str, hits: &mut BTreeMap<String, i64>) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    while i < n {
        let prev_digit = i > 0 && bytes[i - 1].is_ascii_digit();
        if !prev_digit && i + 11 <= n && bytes[i] >= b'1' && bytes[i] <= b'9' {
            let next_digit = i + 11 < n && bytes[i + 11].is_ascii_digit();
            if !next_digit && bytes[i..i + 11].iter().all(|b| b.is_ascii_digit()) && is_valid_tckn(&input[i..i + 11]) {
                inc(hits, "tr_tckn");
                out.push_str("[REDACTED:TCKN]");
                i += 11;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_ipv4_at(bytes: &[u8], start: usize) -> Option<(usize, [u8; 4])> {
    let mut pos = start;
    let mut octs = [0u8; 4];
    for idx in 0..4 {
        if idx > 0 {
            if pos >= bytes.len() || bytes[pos] != b'.' { return None; }
            pos += 1;
        }
        let d_start = pos;
        let mut val: u16 = 0;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            val = val * 10 + (bytes[pos] - b'0') as u16;
            pos += 1;
            if pos - d_start > 3 || val > 255 { return None; }
        }
        if pos == d_start { return None; }
        octs[idx] = val as u8;
    }
    if pos < bytes.len() && is_word(bytes[pos]) { return None; }
    Some((pos, octs))
}

fn redact_private_ip(input: &str, hits: &mut BTreeMap<String, i64>) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    while i < n {
        let word_start = i == 0 || !is_word(bytes[i - 1]);
        if word_start && bytes[i].is_ascii_digit() {
            if let Some((end, [a, b, _, _])) = parse_ipv4_at(bytes, i) {
                let is_priv = a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168);
                if is_priv {
                    inc(hits, "private_ip");
                    out.push_str("[REDACTED:PRIVATE_IP]");
                    i = end;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_string(input: &str, rules: &HashSet<&str>, hits: &mut BTreeMap<String, i64>) -> String {
    let mut out = input.to_string();
    if rules.contains("secret_token") { out = redact_secrets(&out, hits); }
    if rules.contains("iban") { out = redact_iban(&out, hits); }
    if rules.contains("credit_card") { out = redact_cards(&out, hits); }
    if rules.contains("tr_tckn") { out = redact_tckn(&out, hits); }
    if rules.contains("private_ip") { out = redact_private_ip(&out, hits); }
    out
}

pub fn redact_payload(value: &Value, policy: &DlpPolicy) -> (Value, BTreeMap<String, i64>) {
    let mut hits = BTreeMap::new();
    if !policy.enabled {
        return (value.clone(), hits);
    }
    let default_rules = DlpPolicy::default().rules;
    let active = if policy.rules.is_empty() { &default_rules } else { &policy.rules };
    let rule_set: HashSet<&str> = active.iter().map(|s| s.as_str()).collect();
    (walk(value, &rule_set, &mut hits), hits)
}

fn walk(node: &Value, rules: &HashSet<&str>, hits: &mut BTreeMap<String, i64>) -> Value {
    match node {
        Value::Str(s) => Value::Str(redact_string(s, rules, hits)),
        Value::Array(arr) => Value::Array(arr.iter().map(|v| walk(v, rules, hits)).collect()),
        Value::Object(map) => {
            let mut cp = BTreeMap::new();
            for (k, v) in map {
                cp.insert(k.clone(), walk(v, rules, hits));
            }
            Value::Object(cp)
        }
        other => other.clone(),
    }
}
