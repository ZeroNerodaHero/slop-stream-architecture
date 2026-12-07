use axum::extract::State;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::auth::Me;
use crate::{ApiError, AppState};

const CODE_SECS: u64 = 60;
const DEFAULT_ADMIN_SITE: &str = "https://admin.nodentity.xyz";

pub(crate) fn code_key(code: &str) -> String {
    let hash: String = Sha256::digest(code.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    format!("adminsite:code:{hash}")
}

fn admin_site_from(raw: Option<&str>) -> String {
    raw.map(|u| u.trim().trim_end_matches('/'))
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .map(str::to_owned)
        .unwrap_or_else(|| DEFAULT_ADMIN_SITE.to_owned())
}

fn enter_location(site: &str, code: &str) -> String {
    format!("{site}/api/enter?code={code}")
}

fn new_code() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn see_other(location: &str) -> Response {
    let mut res = StatusCode::SEE_OTHER.into_response();
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(location) {
        h.insert(header::LOCATION, v);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    res
}

async fn enter(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
    let Some(me) = me else { return Ok(see_other("/login")) };
    if !s.admins.iter().any(|a| a.id == me.id) {
        let mut res = (StatusCode::FORBIDDEN, "admins only").into_response();
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        return Ok(res);
    }
    let code = new_code();
    let _: () = redis::cmd("SET")
        .arg(code_key(&code))
        .arg(me.id.to_string())
        .arg("EX")
        .arg(CODE_SECS)
        .query_async(&mut s.redis.clone())
        .await?;
    log::info!("{}: off to the admin site", me.name);
    let site = admin_site_from(std::env::var("ADMIN_SITE_URL").ok().as_deref());
    Ok(see_other(&enter_location(&site, &code)))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/admin-site/enter", get(enter))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_admin_site_defaults_to_the_subdomain() {
        assert_eq!(admin_site_from(None), DEFAULT_ADMIN_SITE);
        assert_eq!(admin_site_from(Some("")), DEFAULT_ADMIN_SITE);
        assert_eq!(admin_site_from(Some("javascript:alert(1)")), DEFAULT_ADMIN_SITE);
        assert_eq!(admin_site_from(Some(" https://admin.example.test/ ")), "https://admin.example.test");
    }

    #[test]
    fn a_code_is_kept_only_as_its_hash() {
        let code = new_code();
        assert_eq!(code.len(), 64);
        let key = code_key(&code);
        assert!(key.starts_with("adminsite:code:") && !key.contains(&code));
        assert_eq!(key, code_key(&code));
        assert_eq!(enter_location("https://a.test", "ab"), "https://a.test/api/enter?code=ab");
    }
}
