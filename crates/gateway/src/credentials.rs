//! Server-side issuance and validation. The signing key never goes to a client.
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::{SigningKey, VerifyingKey, pkcs8::EncodePrivateKey};
use jsonwebtoken::{
    Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode, get_current_timestamp,
};
use serde::{Deserialize, Serialize};

const ISSUER: &str = "truman-gateway-v1";
const KIND: &str = "truman-run+jwt";
const MAX_TTL: u64 = 300;
const ALGORITHM: Algorithm = Algorithm::EdDSA;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Claims {
    iss: String,
    aud: String,
    pub sub: String,
    digest: String,
    iat: u64,
    pub exp: u64,
}

fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && value.bytes().all(|b| b.is_ascii_graphic())
}

fn check_scope(audience: &str, digest: &str) -> Result<()> {
    ensure!(
        identifier(audience),
        "expected a nonempty audience of up to 256 printable ASCII bytes without spaces"
    );
    ensure!(
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9')),
        "expected a lowercase SHA-256 task digest"
    );
    Ok(())
}

/// For use inside a trusted backend, after authenticating and authorizing a customer.
pub struct Issuer {
    key: EncodingKey,
    public_key: String,
}

impl Issuer {
    /// Ephemeral issuer for tests and single-process applications. Restarting invalidates tokens.
    pub fn generate() -> Result<Self> {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| anyhow::anyhow!("generating signing key: {e}"))?;
        Self::from_seed(&seed)
    }

    /// Load a dedicated, securely generated 32-byte Ed25519 seed from secret storage.
    pub fn from_seed(seed: &[u8; 32]) -> Result<Self> {
        let signing = SigningKey::from_bytes(seed);
        let key = EncodingKey::from_ed_der(signing.to_pkcs8_der()?.as_bytes());
        Ok(Self {
            key,
            public_key: STANDARD.encode(signing.verifying_key().as_bytes()),
        })
    }

    /// Base64-encoded raw Ed25519 public key for the gateway.
    pub fn public_key(&self) -> String {
        self.public_key.clone()
    }

    /// Grant access to exactly one task and audience for 1–300 seconds.
    /// Derive the opaque customer ID and granted scope from trusted application state.
    pub fn issue(
        &self,
        customer: &str,
        audience: &str,
        digest: &str,
        ttl_seconds: u64,
    ) -> Result<String> {
        check_scope(audience, digest)?;
        ensure!(
            identifier(customer),
            "expected a nonempty customer ID of up to 256 printable ASCII bytes without spaces"
        );
        ensure!(
            (1..=MAX_TTL).contains(&ttl_seconds),
            "expected a lifetime of 1–300 seconds"
        );
        let now = get_current_timestamp();
        self.sign(&Claims {
            iss: ISSUER.into(),
            aud: audience.into(),
            sub: customer.into(),
            digest: digest.into(),
            iat: now,
            exp: now + ttl_seconds,
        })
    }

    fn sign(&self, claims: &Claims) -> Result<String> {
        let mut header = Header::new(ALGORITHM);
        header.typ = Some(KIND.into());
        Ok(encode(&header, claims, &self.key)?)
    }
}

pub(crate) struct Verifier {
    key: DecodingKey,
    validation: Validation,
    digest: String,
}

impl Verifier {
    pub fn new(public_key: &str, audience: &str, digest: &str) -> Result<Self> {
        check_scope(audience, digest)?;
        let bytes: [u8; 32] = STANDARD
            .decode(public_key)?
            .try_into()
            .map_err(|_| anyhow::anyhow!("expected a 32-byte Ed25519 public key"))?;
        let public = VerifyingKey::from_bytes(&bytes)?;
        ensure!(!public.is_weak(), "invalid verification key");
        let mut validation = Validation::new(ALGORITHM);
        validation.set_issuer(&[ISSUER]);
        validation.set_audience(&[audience]);
        validation.set_required_spec_claims(&["exp", "aud", "iss", "sub"]);
        validation.leeway = 0;
        Ok(Self {
            key: DecodingKey::from_ed_der(&bytes),
            validation,
            digest: digest.into(),
        })
    }

    pub fn verify(&self, token: &str) -> Option<Claims> {
        let data = decode::<Claims>(token, &self.key, &self.validation).ok()?;
        let claims = data.claims;
        let now = get_current_timestamp();
        (data.header.typ.as_deref() == Some(KIND)
            && claims.digest == self.digest
            && identifier(&claims.sub)
            && claims.iat <= now
            && now < claims.exp
            && claims.exp.saturating_sub(claims.iat) <= MAX_TTL)
            .then_some(claims)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_boundaries() {
        let issuer = Issuer::generate().unwrap();
        let digest = "a".repeat(64);
        for (sub, aud, task, ttl) in [
            ("", "edge", digest.as_str(), 60),
            ("app:user", "", &digest, 60),
            ("app:user", "edge", "bad", 60),
            ("app:user", "edge", &digest, 0),
            ("app:user", "edge", &digest, MAX_TTL + 1),
        ] {
            assert!(issuer.issue(sub, aud, task, ttl).is_err());
        }
        let verifier = Verifier::new(&issuer.public_key(), "edge", &digest).unwrap();
        let token = issuer.issue("app:user", "edge", &digest, MAX_TTL).unwrap();
        assert_eq!(verifier.verify(&token).unwrap().sub, "app:user");
    }

    #[test]
    fn reject_expired_future_or_overlong_signed_credentials() {
        let issuer = Issuer::generate().unwrap();
        let digest = "f".repeat(64);
        let verifier = Verifier::new(&issuer.public_key(), "edge", &digest).unwrap();
        let now = get_current_timestamp();
        for (iat, exp) in [
            (now - 2, now - 1),
            (now - 1, now),
            (now + 60, now + 90),
            (now, now + MAX_TTL + 1),
        ] {
            let token = issuer
                .sign(&Claims {
                    iss: ISSUER.into(),
                    aud: "edge".into(),
                    digest: digest.clone(),
                    sub: "u".into(),
                    iat,
                    exp,
                })
                .unwrap();
            assert!(verifier.verify(&token).is_none());
        }
    }
}
