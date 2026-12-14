use crate::json::Value;
use std::collections::BTreeMap;

/// Pure Rust stdlib FIPS 180-4 SHA-256 (0 external crates).
pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];

    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1);
            d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a); h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c); h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e); h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g); h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k_pad = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        k_pad[..32].copy_from_slice(&hashed);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }
    let mut o_key = [0u8; 64];
    let mut i_key = [0u8; 64];
    for i in 0..64 {
        o_key[i] = k_pad[i] ^ 0x5c;
        i_key[i] = k_pad[i] ^ 0x36;
    }
    let mut inner = Vec::with_capacity(64 + msg.len());
    inner.extend_from_slice(&i_key);
    inner.extend_from_slice(msg);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(96);
    outer.extend_from_slice(&o_key);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0xf) as usize] as char);
    }
    s
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone)]
pub struct ApprovalContext {
    pub tx_id: String,
    pub call_id: String,
    pub tool: String,
    pub args_hash: String,
    pub actor: String,
    pub expires_at: i64,
}

pub fn hash_args(args: &Value) -> String {
    to_hex(&sha256(args.to_canonical_json().as_bytes()))
}

pub fn sign_approval(ctx: &ApprovalContext, secret: &str) -> String {
    let mut map = BTreeMap::new();
    map.insert("actor".to_string(), Value::Str(if ctx.actor.is_empty() { "anonymous".into() } else { ctx.actor.clone() }));
    map.insert("argsHash".to_string(), Value::Str(ctx.args_hash.clone()));
    map.insert("callId".to_string(), Value::Str(ctx.call_id.clone()));
    map.insert("expiresAt".to_string(), Value::Int(ctx.expires_at));
    map.insert("tool".to_string(), Value::Str(ctx.tool.clone()));
    map.insert("txId".to_string(), Value::Str(ctx.tx_id.clone()));
    let msg = Value::Object(map).to_canonical_json();
    to_hex(&hmac_sha256(secret.as_bytes(), msg.as_bytes()))
}

pub fn verify_approval(token: &str, ctx: &ApprovalContext, secret: &str, now_ms: i64) -> Result<(), &'static str> {
    if token.is_empty() || secret.is_empty() {
        return Err("missing_approval_token");
    }
    if ctx.expires_at <= 0 || now_ms > ctx.expires_at {
        return Err("approval_token_expired");
    }
    let expected = sign_approval(ctx, secret);
    if !constant_time_eq(token.as_bytes(), expected.as_bytes()) {
        return Err("invalid_approval_signature");
    }
    Ok(())
}

/// Base64URL decoder (RFC 4648 Section 5, unpadded or padded).
pub fn base64url_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut vals = Vec::with_capacity(input.len());
    for b in input.bytes() {
        if b == b'=' { break; }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return Err("invalid base64url char".into()),
        };
        vals.push(v);
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i < vals.len() {
        let rem = vals.len() - i;
        if rem < 2 { return Err("invalid base64url len".into()); }
        out.push((vals[i] << 2) | (vals[i + 1] >> 4));
        if rem >= 3 {
            out.push((vals[i + 1] << 4) | (vals[i + 2] >> 2));
        }
        if rem >= 4 {
            out.push((vals[i + 2] << 6) | vals[i + 3]);
        }
        i += 4;
    }
    Ok(out)
}

// --- Pure Rust stdlib BigUint RSA-SHA256 (PKCS#1 v1.5) verifier ---
#[derive(Clone, PartialEq, Eq)]
struct BigUint {
    limbs: Vec<u32>, // little-endian base 2^32
}

impl BigUint {
    fn from_be_bytes(bytes: &[u8]) -> Self {
        let mut limbs = Vec::with_capacity((bytes.len() + 3) / 4);
        let mut i = bytes.len();
        while i > 0 {
            let start = i.saturating_sub(4);
            let mut val = 0u32;
            for &b in &bytes[start..i] {
                val = (val << 8) | (b as u32);
            }
            limbs.push(val);
            i = start;
        }
        let mut r = Self { limbs };
        r.trim();
        r
    }

    fn to_be_bytes_padded(&self, len: usize) -> Vec<u8> {
        let mut out = vec![0u8; len];
        for (idx, &limb) in self.limbs.iter().enumerate() {
            let bs = limb.to_be_bytes();
            for j in 0..4 {
                let pos = idx * 4 + (3 - j);
                if pos < len {
                    out[len - 1 - pos] = bs[j];
                }
            }
        }
        out
    }

    fn trim(&mut self) {
        while self.limbs.last() == Some(&0) {
            self.limbs.pop();
        }
    }

    fn cmp_mag(&self, other: &Self) -> std::cmp::Ordering {
        if self.limbs.len() != other.limbs.len() {
            return self.limbs.len().cmp(&other.limbs.len());
        }
        for i in (0..self.limbs.len()).rev() {
            if self.limbs[i] != other.limbs[i] {
                return self.limbs[i].cmp(&other.limbs[i]);
            }
        }
        std::cmp::Ordering::Equal
    }

    fn bit_len(&self) -> usize {
        if self.limbs.is_empty() { return 0; }
        let top = *self.limbs.last().unwrap();
        (self.limbs.len() - 1) * 32 + (32 - top.leading_zeros() as usize)
    }

    fn bit(&self, idx: usize) -> bool {
        let limb = idx / 32;
        if limb >= self.limbs.len() { return false; }
        ((self.limbs[limb] >> (idx % 32)) & 1) == 1
    }

    fn shl1_set(&mut self, bit: bool) {
        let mut carry = if bit { 1u32 } else { 0u32 };
        for l in &mut self.limbs {
            let next_carry = *l >> 31;
            *l = (*l << 1) | carry;
            carry = next_carry;
        }
        if carry != 0 {
            self.limbs.push(carry);
        }
    }

    fn sub_assign(&mut self, other: &Self) {
        let mut borrow = 0i64;
        for i in 0..self.limbs.len() {
            let a = self.limbs[i] as i64;
            let b = if i < other.limbs.len() { other.limbs[i] as i64 } else { 0 };
            let mut diff = a - b - borrow;
            if diff < 0 {
                diff += 1i64 << 32;
                borrow = 1;
            } else {
                borrow = 0;
            }
            self.limbs[i] = diff as u32;
        }
        self.trim();
    }

    fn mul(&self, other: &Self) -> Self {
        let mut res = vec![0u32; self.limbs.len() + other.limbs.len()];
        for (i, &a) in self.limbs.iter().enumerate() {
            let mut carry = 0u64;
            for (j, &b) in other.limbs.iter().enumerate() {
                let prod = (a as u64) * (b as u64) + (res[i + j] as u64) + carry;
                res[i + j] = prod as u32;
                carry = prod >> 32;
            }
            res[i + other.limbs.len()] = carry as u32;
        }
        let mut r = Self { limbs: res };
        r.trim();
        r
    }

    fn rem(&self, modulus: &Self) -> Self {
        if self.cmp_mag(modulus) == std::cmp::Ordering::Less {
            return self.clone();
        }
        let mut rem = Self { limbs: Vec::new() };
        for idx in (0..self.bit_len()).rev() {
            rem.shl1_set(self.bit(idx));
            if rem.cmp_mag(modulus) != std::cmp::Ordering::Less {
                rem.sub_assign(modulus);
            }
        }
        rem
    }

    fn modpow(&self, exp: &Self, modulus: &Self) -> Self {
        let mut result = Self { limbs: vec![1] };
        let mut base = self.rem(modulus);
        for idx in 0..exp.bit_len() {
            if exp.bit(idx) {
                result = result.mul(&base).rem(modulus);
            }
            base = base.mul(&base).rem(modulus);
        }
        result
    }
}

/// Verifies an RSASSA-PKCS1-v1_5 SHA-256 signature using raw JWK modulus (n) and exponent (e).
pub fn verify_rs256(n_bytes: &[u8], e_bytes: &[u8], msg: &[u8], sig_bytes: &[u8]) -> bool {
    let k = n_bytes.len();
    if k < 128 || sig_bytes.len() != k {
        return false;
    }
    let n = BigUint::from_be_bytes(n_bytes);
    let e = BigUint::from_be_bytes(e_bytes);
    let s = BigUint::from_be_bytes(sig_bytes);
    if s.cmp_mag(&n) != std::cmp::Ordering::Less {
        return false;
    }
    let m = s.modpow(&e, &n);
    let em = m.to_be_bytes_padded(k);

    // DER DigestInfo prefix for SHA-256 (RFC 8017 Section 9.2)
    const DIGEST_INFO_PREFIX: [u8; 19] = [
        0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
        0x05, 0x00, 0x04, 0x20,
    ];
    let hash = sha256(msg);
    let t_len = DIGEST_INFO_PREFIX.len() + hash.len();
    if k < t_len + 11 {
        return false;
    }
    let mut expected = Vec::with_capacity(k);
    expected.push(0x00);
    expected.push(0x01);
    for _ in 0..(k - t_len - 3) {
        expected.push(0xff);
    }
    expected.push(0x00);
    expected.extend_from_slice(&DIGEST_INFO_PREFIX);
    expected.extend_from_slice(&hash);

    constant_time_eq(&em, &expected)
}
