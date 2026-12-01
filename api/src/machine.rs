use std::sync::OnceLock;

use axum::http::{HeaderName, HeaderValue};
use axum::response::Response;

pub(crate) const HUB: &str = "hub";
pub(crate) const SERVED_BY: HeaderName = HeaderName::from_static("x-served-by");
pub(crate) const SERVED_INSTANCE: HeaderName = HeaderName::from_static("x-served-instance");

pub(crate) fn clean(raw: Option<&str>) -> String {
    let name: String = raw.unwrap_or("").trim().to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-').take(32).collect();
    if name.is_empty() { HUB.to_owned() } else { name }
}

pub(crate) fn name() -> &'static str {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| clean(std::env::var("MACHINE_NAME").ok().as_deref()))
}

pub(crate) fn instance_of(raw: Option<&str>) -> u8 {
    raw.and_then(|v| v.trim().parse::<u8>().ok()).filter(|i| (1..=8).contains(i)).unwrap_or(1)
}

pub(crate) fn instance() -> u8 {
    static INSTANCE: OnceLock<u8> = OnceLock::new();
    *INSTANCE.get_or_init(|| instance_of(std::env::var("INSTANCE").ok().as_deref()))
}

pub(crate) async fn served_by(mut res: Response) -> Response {
    if let Ok(v) = HeaderValue::from_str(name()) {
        res.headers_mut().insert(SERVED_BY, v);
    }
    res.headers_mut().insert(SERVED_INSTANCE, HeaderValue::from(u16::from(instance())));
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use axum::Router;

    #[test]
    fn a_machine_name_is_its_registry_name_or_hub() {
        assert_eq!(clean(Some("pc1")), "pc1");
        assert_eq!(clean(Some(" Home-PC \n")), "home-pc");
        assert_eq!(clean(Some("pc1\r\nx-evil: 1")), "pc1x-evil1");
        assert_eq!(clean(Some("")), "hub");
        assert_eq!(clean(None), "hub");
        assert_eq!(clean(Some(&"a".repeat(80))).len(), 32);
    }

    #[test]
    fn an_instance_is_1_to_8_and_1_when_unset() {
        assert_eq!(instance_of(None), 1);
        assert_eq!(instance_of(Some("")), 1);
        assert_eq!(instance_of(Some("3")), 3);
        assert_eq!(instance_of(Some(" 8 ")), 8);
        assert_eq!(instance_of(Some("0")), 1);
        assert_eq!(instance_of(Some("9")), 1);
        assert_eq!(instance_of(Some("two")), 1);
    }

    #[tokio::test]
    async fn every_answer_says_which_machine_served_it() {
        let app = Router::new().route("/x", get(|| async { "ok" })).layer(axum::middleware::map_response(served_by));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let res = reqwest::get(format!("http://{addr}/x")).await.unwrap();
        assert_eq!(res.headers().get("x-served-by").and_then(|v| v.to_str().ok()), Some(name()));
        assert_eq!(res.headers().get("x-served-instance").and_then(|v| v.to_str().ok()), Some(instance().to_string().as_str()));
    }
}
