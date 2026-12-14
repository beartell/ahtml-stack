use crate::crypto::{base64url_decode, verify_rs256};
use crate::json::{self, Value};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct OidcVerifier {
    pub jwks_path: String,
    pub issuer: String,
    pub audience: String,
}

impl OidcVerifier {
    pub fn new(jwks_path: String, issuer: String, audience: String) -> Self {
        Self { jwks_path, issuer, audience }
    }

    pub fn authenticate_header(&self, auth_header: Option<&str>) -> Result<String, String> {
        let h = auth_header.unwrap_or("").trim();
        if h.len() < 8 || !h[..7].eq_ignore_ascii_case("Bearer ") {
            return Err("missing_bearer_token".into());
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        self.verify_jwt(h[7..].trim(), now)
    }

    pub fn verify_jwt(&self, token: &str, now_sec: i64) -> Result<String, String> {
        let parts: Vec<&str> = token.trim().split('.').collect();
        if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
            return Err("malformed_jwt".into());
        }
        let hdr_raw = base64url_decode(parts[0]).map_err(|_| "malformed_jwt")?;
        let pay_raw = base64url_decode(parts[1]).map_err(|_| "malformed_jwt")?;
        let sig_bytes = base64url_decode(parts[2]).map_err(|_| "malformed_jwt")?;

        let hdr = json::parse(std::str::from_utf8(&hdr_raw).map_err(|_| "malformed_jwt")?)
            .map_err(|_| "malformed_jwt")?;
        let claims = json::parse(std::str::from_utf8(&pay_raw).map_err(|_| "malformed_jwt")?)
            .map_err(|_| "malformed_jwt")?;

        if hdr.get("alg").and_then(|v| v.as_str()) != Some("RS256") {
            return Err("unsupported_alg".into());
        }
        let kid = hdr.get("kid").and_then(|v| v.as_str()).unwrap_or("");

        let jwks_str = fs::read_to_string(&self.jwks_path).map_err(|_| "jwks_load_error")?;
        let jwks_doc = json::parse(&jwks_str).map_err(|_| "jwks_parse_error")?;
        let keys = jwks_doc.get("keys").and_then(|v| v.as_array()).ok_or("jwks_empty")?;

        let matching = keys.iter().find(|k| {
            k.get("kty").and_then(|v| v.as_str()) == Some("RSA")
                && (k.get("use").is_none() || k.get("use").and_then(|v| v.as_str()) == Some("sig"))
                && (kid.is_empty() || k.get("kid").and_then(|v| v.as_str()) == Some(kid))
        }).ok_or("unknown_signing_key")?;

        let n_b64 = matching.get("n").and_then(|v| v.as_str()).ok_or("bad_jwk")?;
        let e_b64 = matching.get("e").and_then(|v| v.as_str()).ok_or("bad_jwk")?;
        let n_bytes = base64url_decode(n_b64).map_err(|_| "bad_jwk")?;
        let e_bytes = base64url_decode(e_b64).map_err(|_| "bad_jwk")?;

        let signing_input = format!("{}.{}", parts[0], parts[1]);
        if !verify_rs256(&n_bytes, &e_bytes, signing_input.as_bytes(), &sig_bytes) {
            return Err("invalid_jwt_signature".into());
        }

        let exp = claims.get("exp").and_then(|v| v.as_i64()).ok_or("missing_exp_claim")?;
        if now_sec > exp + 5 {
            return Err("token_expired".into());
        }
        if let Some(nbf_val) = claims.get("nbf") {
            let nbf = nbf_val.as_i64().ok_or("invalid_nbf_claim")?;
            if now_sec + 5 < nbf {
                return Err("token_not_active".into());
            }
        }
        if !self.issuer.is_empty() && claims.get("iss").and_then(|v| v.as_str()) != Some(self.issuer.as_str()) {
            return Err("invalid_issuer".into());
        }
        if !self.audience.is_empty() {
            let aud_ok = match claims.get("aud") {
                Some(Value::Str(s)) => s == &self.audience,
                Some(Value::Array(arr)) => arr.iter().any(|a| a.as_str() == Some(self.audience.as_str())),
                _ => false,
            };
            if !aud_ok {
                return Err("invalid_audience".into());
            }
        }

        for field in ["preferred_username", "email", "sub"] {
            if let Some(s) = claims.get(field).and_then(|v| v.as_str()) {
                let clean: String = s.chars().filter(|&c| c >= ' ' && c != '\x7f').take(120).collect();
                let trimmed = clean.trim();
                if !trimmed.is_empty() {
                    return Ok(trimmed.to_string());
                }
            }
        }
        Err("missing_subject".into())
    }
}
