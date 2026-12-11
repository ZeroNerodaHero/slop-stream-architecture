use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::{Account, Me};
use crate::{dms, notify, presence, shield};
use crate::{ApiError, AppState, Name};

pub(crate) const FRAME_STATES: [&str; 3] = ["pending", "none", "on"];
pub(crate) const ASK_FIRST: &str = "ask first";
pub(crate) const STAYS_ON: &str = "shield stays on";
pub(crate) const WAITING: &str = "waiting for them";
const NO_KEYS: &str = "set up private messages first";
const TRY_LATER: &str = "try again later";
const NO_REQUEST: &str = "no request";
const REQUEST_WORDS: &str = "wants to turn on shield";
const REQUESTS_PER_HOUR: i64 = 10;
const DECLINE_SECS: i64 = 60 * 60;

pub(crate) fn on_with(c: &shield::Config, name: &str) -> bool {
    c.keys && c.dms && c.optin && c.allows(name)
}

pub(crate) fn on_for(s: &AppState, me: &Account) -> bool {
    on_with(&s.shield, &me.name)
}

fn gate(s: &AppState, me: Option<Account>) -> Result<Account, ApiError> {
    shield::gate(s, me, s.shield.keys && s.shield.dms && s.shield.optin)
}

fn declined_key(requester: Uuid, other: Uuid) -> String {
    let (lo, hi) = if requester < other { (requester, other) } else { (other, requester) };
    format!("shield:optin:declined:{lo}:{hi}:{requester}")
}

fn answer(status: StatusCode, body: Value) -> Response {
    let mut r = shield::no_store(body);
    *r.status_mut() = status;
    r
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Pending {
    pub(crate) by: Uuid,
    pub(crate) name: String,
    pub(crate) at: i64,
}

pub(crate) async fn pending(db: &PgPool, a: Uuid, b: Uuid) -> Result<Option<Pending>, sqlx::Error> {
    let row: Option<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT r.requested_by, s.name, (EXTRACT(EPOCH FROM r.requested_at) * 1000)::bigint
         FROM dm_shield_requests r JOIN streamers s ON s.id = r.requested_by
         WHERE r.a = LEAST($1, $2) AND r.b = GREATEST($1, $2) AND r.requested_at > now() - interval '7 days'",
    )
    .bind(a)
    .bind(b)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|(by, name, at)| Pending { by, name, at }))
}

pub(crate) fn pending_json(p: Option<&Pending>) -> Value {
    p.map(|p| json!({ "by": p.name, "at": p.at })).unwrap_or(Value::Null)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Asked {
    Fresh(i64),
    Again(i64),
    Theirs(Pending),
    On,
}

pub(crate) async fn ask(db: &PgPool, me: Uuid, other: Uuid) -> Result<Asked, sqlx::Error> {
    if dms::shield_of(db, me, other).await?.0 {
        return Ok(Asked::On);
    }
    for _ in 0..2 {
        let fresh: Option<i64> = sqlx::query_scalar(
            "INSERT INTO dm_shield_requests (a, b, requested_by) VALUES (LEAST($1, $2), GREATEST($1, $2), $1)
             ON CONFLICT (a, b) DO UPDATE SET requested_by = EXCLUDED.requested_by, requested_at = now()
             WHERE dm_shield_requests.requested_at <= now() - interval '7 days'
             RETURNING (EXTRACT(EPOCH FROM requested_at) * 1000)::bigint",
        )
        .bind(me)
        .bind(other)
        .fetch_optional(db)
        .await?;
        if let Some(at) = fresh {
            return Ok(Asked::Fresh(at));
        }
        match pending(db, me, other).await? {
            Some(p) if p.by == me => return Ok(Asked::Again(p.at)),
            Some(p) => return Ok(Asked::Theirs(p)),
            None => continue,
        }
    }
    Err(sqlx::Error::RowNotFound)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Dropped {
    Gone,
    NotYours,
    Missing,
}

pub(crate) async fn withdraw(db: &PgPool, me: Uuid, other: Uuid, requester: Uuid) -> Result<Dropped, sqlx::Error> {
    let gone = sqlx::query(
        "DELETE FROM dm_shield_requests
         WHERE a = LEAST($1, $2) AND b = GREATEST($1, $2) AND requested_by = $3 AND requested_at > now() - interval '7 days'",
    )
    .bind(me)
    .bind(other)
    .bind(requester)
    .execute(db)
    .await?
    .rows_affected();
    if gone > 0 {
        return Ok(Dropped::Gone);
    }
    Ok(if pending(db, me, other).await?.is_some() { Dropped::NotYours } else { Dropped::Missing })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Accepted {
    On { id: i64, at: i64 },
    Already { by: Option<String>, at: Option<i64>, id: Option<i64> },
    AskFirst,
    Yours,
}

pub(crate) async fn accept(db: &PgPool, me: Uuid, other: Uuid, env: &Value, mid: &[u8]) -> Result<Accepted, ApiError> {
    let mut tx = db.begin().await?;
    let taken: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM dm_shield_requests
         WHERE a = LEAST($1, $2) AND b = GREATEST($1, $2) AND requested_by = $2 AND requested_at > now() - interval '7 days'
         RETURNING requested_by",
    )
    .bind(me)
    .bind(other)
    .fetch_optional(&mut *tx)
    .await?;
    if taken.is_none() {
        tx.rollback().await?;
        let now: Option<(bool, Option<String>, i64, Option<i64>)> = sqlx::query_as(
            "SELECT d.enabled, s.name, (EXTRACT(EPOCH FROM d.changed_at) * 1000)::bigint, d.control_id
             FROM dm_shield d LEFT JOIN streamers s ON s.id = d.changed_by
             WHERE d.a = LEAST($1, $2) AND d.b = GREATEST($1, $2)",
        )
        .bind(me)
        .bind(other)
        .fetch_optional(db)
        .await?;
        if let Some((true, by, at, id)) = now {
            return Ok(Accepted::Already { by, at: Some(at), id });
        }
        return Ok(match pending(db, me, other).await? {
            Some(p) if p.by == me => Accepted::Yours,
            _ => Accepted::AskFirst,
        });
    }
    let (id, at) = dms::insert_sealed(&mut *tx, me, other, env, mid, Some("shield_on")).await?;
    dms::upsert_shield(&mut *tx, me, other, true, id).await?;
    tx.commit().await?;
    Ok(Accepted::On { id, at })
}

async fn request(State(s): State<AppState>, Name(name): Name, Me(me): Me) -> Result<Response, ApiError> {
    let me = gate(&s, me)?;
    let other = dms::friend_of(&s, &me, name).await?;
    if shield::current_key(&s.db, me.id).await?.is_none() {
        return Err(ApiError::new(StatusCode::CONFLICT, NO_KEYS));
    }
    let held: i64 = redis::cmd("TTL").arg(declined_key(me.id, other.id)).query_async(&mut s.redis.clone()).await?;
    if held > 0 {
        return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, TRY_LATER).retry_after(held));
    }
    crate::auth::limit(&s, &format!("rl:dmshieldreq:{}", me.id), dms::HOUR_SECS, REQUESTS_PER_HOUR, TRY_LATER).await?;
    match ask(&s.db, me.id, other.id).await? {
        Asked::On => {
            let (on, by, at) = dms::shield_of(&s.db, me.id, other.id).await?;
            Ok(answer(StatusCode::CONFLICT, json!({ "error": "already on", "shield": { "on": on, "by": by, "at": at } })))
        }
        Asked::Theirs(p) => Ok(answer(StatusCode::CONFLICT, json!({ "error": "they asked first", "pending": pending_json(Some(&p)) }))),
        Asked::Again(at) => Ok(answer(StatusCode::OK, json!({ "pending": { "by": me.name, "at": at } }))),
        Asked::Fresh(at) => {
            notify::messaged(&s, &other, &me, REQUEST_WORDS).await;
            presence::publish_dm_shield_req(&mut s.redis.clone(), &me.name, &other.name, Some(&me.name), Some(at), "pending").await;
            log::info!("{}: shield request to {}", me.name, other.name);
            Ok(answer(StatusCode::OK, json!({ "pending": { "by": me.name, "at": at } })))
        }
    }
}

async fn cancel(State(s): State<AppState>, Name(name): Name, Me(me): Me) -> Result<Response, ApiError> {
    let me = gate(&s, me)?;
    let other = dms::peer(&s.db, &me, name).await?;
    crate::auth::limit(&s, &format!("rl:dmshield:{}", me.id), dms::HOUR_SECS, dms::DMSHIELD_PER_HOUR, "too many shield changes").await?;
    match withdraw(&s.db, me.id, other.id, me.id).await? {
        Dropped::Gone => {
            presence::publish_dm_shield_req(&mut s.redis.clone(), &me.name, &other.name, None, None, "none").await;
            log::info!("{}: shield request to {} cancelled", me.name, other.name);
            Ok(answer(StatusCode::OK, json!({ "pending": null })))
        }
        Dropped::NotYours => Err(ApiError::new(StatusCode::FORBIDDEN, "only who asked cancels")),
        Dropped::Missing => Err(ApiError::new(StatusCode::NOT_FOUND, NO_REQUEST)),
    }
}

async fn decline(State(s): State<AppState>, Name(name): Name, Me(me): Me) -> Result<Response, ApiError> {
    let me = gate(&s, me)?;
    let other = dms::peer(&s.db, &me, name).await?;
    crate::auth::limit(&s, &format!("rl:dmshield:{}", me.id), dms::HOUR_SECS, dms::DMSHIELD_PER_HOUR, "too many shield changes").await?;
    match withdraw(&s.db, me.id, other.id, other.id).await? {
        Dropped::Gone => {
            let mut r = s.redis.clone();
            let () = redis::cmd("SET").arg(declined_key(other.id, me.id)).arg(1).arg("EX").arg(DECLINE_SECS).query_async(&mut r).await?;
            presence::publish_dm_shield_req(&mut r, &me.name, &other.name, None, None, "none").await;
            log::info!("{}: shield request from {} declined", me.name, other.name);
            Ok(answer(StatusCode::OK, json!({ "pending": null })))
        }
        Dropped::NotYours => Err(ApiError::new(StatusCode::FORBIDDEN, "cancel it instead")),
        Dropped::Missing => Err(ApiError::new(StatusCode::NOT_FOUND, NO_REQUEST)),
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/dm/{name}/shield/request", post(request))
        .route("/api/dm/{name}/shield/cancel", post(cancel))
        .route("/api/dm/{name}/shield/decline", post(decline))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Method;

    fn config(pairs: &[&str], allow: &str) -> shield::Config {
        let on: Vec<String> = pairs.iter().map(|p| p.to_string()).collect();
        let allow = allow.to_string();
        shield::Config::from_vars(move |k| if k == "SHIELD_ALLOW_NAMES" { Some(allow.clone()) } else { on.iter().any(|p| p == k).then(|| "1".to_string()) })
    }

    #[test]
    fn opt_in_needs_keys_dms_and_its_own_flag_and_the_allowlist() {
        let me = Account { id: Uuid::nil(), name: "billy".into() };
        let all = ["SHIELD_KEYS", "SHIELD_DMS", "SHIELD_OPTIN"];
        assert!(on_with(&config(&all, ""), "billy"));
        for missing in all {
            let c = config(&all.iter().copied().filter(|f| *f != missing).collect::<Vec<_>>(), "");
            assert!(!on_with(&c, "billy"), "{missing} off");
            assert_eq!(shield::gate_with(&c, Some(me.clone()), c.keys && c.dms && c.optin).unwrap_err().status(), StatusCode::NOT_FOUND);
        }
        let others = config(&all, "alice");
        assert!(!on_with(&others, "billy") && on_with(&others, "alice"));
        assert_eq!(shield::gate_with(&others, Some(me.clone()), true).unwrap_err().status(), StatusCode::NOT_FOUND);
        assert!(!config(&[], "").optin);
        assert_eq!(declined_key(Uuid::from_u128(2), Uuid::from_u128(1)), format!("shield:optin:declined:{}:{}:{}", Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(2)));
        for path in ["/api/dm/{name}/shield/request", "/api/dm/{name}/shield/cancel", "/api/dm/{name}/shield/decline"] {
            assert_eq!(crate::ratelimit::api_rule(&Method::POST, path), crate::ratelimit::WRITE);
        }
        for words in [ASK_FIRST, STAYS_ON, WAITING, NO_KEYS, TRY_LATER, NO_REQUEST, REQUEST_WORDS] {
            assert!(words.split_whitespace().count() <= 8);
        }
    }

    mod db {
        use super::*;
        use crate::auth::tests::{row, test_db};
        use crate::dms::{set_shield, shield_off, thread, BeforeQuery, ShieldBody, ShieldOffBody};
        use axum::extract::Query;
        use axum::Json;
        use ed25519_dalek::SigningKey;

        const ALL: [&str; 3] = ["SHIELD_KEYS", "SHIELD_DMS", "SHIELD_OPTIN"];

        struct Person {
            who: Account,
            sk: SigningKey,
            kid: [u8; 16],
        }

        async fn person(s: &AppState, tag: &str, keys: bool) -> Person {
            let name = format!("so{tag}{}{}", std::process::id(), rand::random::<u16>());
            let who = Account { id: row(&s.db, &name, Some("h")).await, name };
            let sk = SigningKey::from_bytes(&rand::random());
            let kid: [u8; 16] = rand::random();
            if keys {
                set_keys(s, &who, &sk, &kid).await;
            }
            for k in [format!("rl:dmshield:{}", who.id), format!("rl:dmshieldreq:{}", who.id)] {
                let () = redis::cmd("DEL").arg(k).query_async(&mut s.redis.clone()).await.unwrap();
            }
            Person { who, sk, kid }
        }

        async fn set_keys(s: &AppState, who: &Account, sk: &SigningKey, kid: &[u8; 16]) {
            sqlx::query("INSERT INTO shield_keys (user_id, kid, x25519, ed25519, binding_sig, created_ms) VALUES ($1, $2, $3, $4, $5, 1)")
                .bind(who.id)
                .bind(&kid[..])
                .bind(&rand::random::<[u8; 32]>()[..])
                .bind(&sk.verifying_key().to_bytes()[..])
                .bind(&[0u8; 64][..])
                .execute(&s.db)
                .await
                .unwrap();
        }

        async fn befriend(s: &AppState, a: &Person, b: &Person) {
            for (x, y) in [(a.who.id, b.who.id), (b.who.id, a.who.id)] {
                sqlx::query("INSERT INTO follows (follower_id, followed_id) VALUES ($1, $2)").bind(x).bind(y).execute(&s.db).await.unwrap();
            }
        }

        fn env(from: &Person, to: &Person) -> Value {
            shield::test_env(&from.sk, from.who.id, to.who.id, &from.kid, &to.kid, rand::random())
        }

        fn code(r: &Result<Response, ApiError>) -> StatusCode {
            match r {
                Ok(r) => r.status(),
                Err(e) => e.status(),
            }
        }

        async fn body(r: Result<Response, ApiError>) -> Value {
            let r = r.unwrap();
            let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        }

        async fn ask_of(s: &AppState, from: &Person, to: &Person) -> Result<Response, ApiError> {
            request(State(s.clone()), Name(to.who.name.clone()), Me(Some(from.who.clone()))).await
        }

        async fn cancel_of(s: &AppState, from: &Person, to: &Person) -> Result<Response, ApiError> {
            cancel(State(s.clone()), Name(to.who.name.clone()), Me(Some(from.who.clone()))).await
        }

        async fn decline_of(s: &AppState, from: &Person, to: &Person) -> Result<Response, ApiError> {
            decline(State(s.clone()), Name(to.who.name.clone()), Me(Some(from.who.clone()))).await
        }

        async fn flip(s: &AppState, from: &Person, to: &Person, on: bool) -> (StatusCode, Value) {
            let b: ShieldBody = serde_json::from_value(json!({ "on": on, "sealed": env(from, to) })).unwrap();
            match set_shield(State(s.clone()), Name(to.who.name.clone()), Me(Some(from.who.clone())), Ok(Json(b))).await {
                Ok((status, Json(v))) => (status, v),
                Err(e) => (e.status(), json!({ "error": e.message() })),
            }
        }

        async fn shield_row(s: &AppState, a: &Person, b: &Person) -> Option<bool> {
            sqlx::query_scalar("SELECT enabled FROM dm_shield WHERE a = LEAST($1, $2) AND b = GREATEST($1, $2)").bind(a.who.id).bind(b.who.id).fetch_optional(&s.db).await.unwrap()
        }

        async fn notices(s: &AppState, a: &Person, b: &Person, notice: &str) -> i64 {
            sqlx::query_scalar("SELECT count(*) FROM dms WHERE LEAST(from_id, to_id) = LEAST($1, $2) AND GREATEST(from_id, to_id) = GREATEST($1, $2) AND notice = $3")
                .bind(a.who.id)
                .bind(b.who.id)
                .bind(notice)
                .fetch_one(&s.db)
                .await
                .unwrap()
        }

        async fn requests(s: &AppState, a: &Person, b: &Person) -> i64 {
            sqlx::query_scalar("SELECT count(*) FROM dm_shield_requests WHERE a = LEAST($1, $2) AND b = GREATEST($1, $2)").bind(a.who.id).bind(b.who.id).fetch_one(&s.db).await.unwrap()
        }

        async fn shield_seen(s: &AppState, me: &Person, other: &Person) -> Value {
            let Json(v) = thread(State(s.clone()), Name(other.who.name.clone()), Me(Some(me.who.clone())), Ok(Query(BeforeQuery::default()))).await.unwrap();
            v["shield"].clone()
        }

        async fn gone(s: &AppState, people: &[&Person]) {
            let ids: Vec<Uuid> = people.iter().map(|p| p.who.id).collect();
            sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(ids).execute(&s.db).await.unwrap();
        }

        #[tokio::test]
        #[ignore]
        async fn shield_optin_request_cancel_decline_and_who_may_do_each() {
            let s = crate::test_state(test_db().await, config(&ALL, "")).await;
            let a = person(&s, "a", true).await;
            let b = person(&s, "b", false).await;
            let c = person(&s, "c", true).await;
            befriend(&s, &a, &b).await;

            assert_eq!(code(&ask_of(&s, &c, &a).await), StatusCode::FORBIDDEN, "a stranger cannot ask");
            let nokeys = ask_of(&s, &b, &a).await.unwrap_err();
            assert_eq!((nokeys.status(), nokeys.message().to_string()), (StatusCode::CONFLICT, NO_KEYS.to_string()));
            set_keys(&s, &b.who, &b.sk, &b.kid).await;

            let first = body(ask_of(&s, &a, &b).await).await;
            assert_eq!(first["pending"]["by"], a.who.name.as_str());
            let again = body(ask_of(&s, &a, &b).await).await;
            assert_eq!(again["pending"]["at"], first["pending"]["at"], "asking twice keeps the one request");
            assert_eq!(requests(&s, &a, &b).await, 1);
            let told: i64 = sqlx::query_scalar("SELECT count(*) FROM notifications WHERE user_id = $1 AND actor_id = $2 AND text = $3").bind(b.who.id).bind(a.who.id).bind(REQUEST_WORDS).fetch_one(&s.db).await.unwrap();
            assert_eq!(told, 1);

            let theirs = ask_of(&s, &b, &a).await.unwrap();
            assert_eq!(theirs.status(), StatusCode::CONFLICT);
            assert_eq!(body(Ok(theirs)).await["pending"]["by"], a.who.name.as_str(), "the other side is shown accept instead");

            let seen = shield_seen(&s, &b, &a).await;
            assert_eq!((seen["on"].clone(), seen["optin"].clone(), seen["pending"]["by"].clone()), (json!(false), json!(true), json!(a.who.name)));

            assert_eq!(code(&cancel_of(&s, &c, &a).await), StatusCode::NOT_FOUND, "a third person has no request to cancel");
            assert_eq!(code(&decline_of(&s, &c, &a).await), StatusCode::NOT_FOUND);
            assert_eq!(code(&cancel_of(&s, &b, &a).await), StatusCode::FORBIDDEN, "only who asked cancels");
            assert_eq!(code(&decline_of(&s, &a, &b).await), StatusCode::FORBIDDEN, "who asked cannot decline");
            assert_eq!(flip(&s, &c, &a, true).await.0, StatusCode::FORBIDDEN, "a stranger cannot accept");
            let (status, said) = flip(&s, &a, &b, true).await;
            assert_eq!((status, said["code"].clone()), (StatusCode::CONFLICT, json!("yours")), "who asked cannot accept");
            assert_eq!(requests(&s, &a, &b).await, 1);

            assert_eq!(body(cancel_of(&s, &a, &b).await).await, json!({ "pending": null }));
            assert_eq!(requests(&s, &a, &b).await, 0);
            assert_eq!(code(&cancel_of(&s, &a, &b).await), StatusCode::NOT_FOUND);

            body(ask_of(&s, &a, &b).await).await;
            assert_eq!(body(decline_of(&s, &b, &a).await).await, json!({ "pending": null }));
            assert_eq!(requests(&s, &a, &b).await, 0);
            assert!(shield_seen(&s, &a, &b).await["pending"].is_null());
            let cooled = ask_of(&s, &a, &b).await.unwrap_err();
            assert_eq!((cooled.status(), cooled.message().to_string()), (StatusCode::TOO_MANY_REQUESTS, TRY_LATER.to_string()), "a declined ask waits an hour");
            body(ask_of(&s, &b, &a).await).await;
            assert_eq!(code(&cancel_of(&s, &b, &a).await), StatusCode::OK, "the one who declined may still ask");

            let () = redis::cmd("DEL").arg(declined_key(a.who.id, b.who.id)).query_async(&mut s.redis.clone()).await.unwrap();
            let () = redis::cmd("DEL").arg(format!("rl:dmshieldreq:{}", a.who.id)).query_async(&mut s.redis.clone()).await.unwrap();
            for _ in 0..REQUESTS_PER_HOUR {
                assert_eq!(code(&ask_of(&s, &a, &b).await), StatusCode::OK);
            }
            assert_eq!(code(&ask_of(&s, &a, &b).await), StatusCode::TOO_MANY_REQUESTS, "ten asks an hour");

            sqlx::query("UPDATE dm_shield_requests SET requested_at = now() - interval '8 days' WHERE a = LEAST($1, $2) AND b = GREATEST($1, $2)").bind(a.who.id).bind(b.who.id).execute(&s.db).await.unwrap();
            assert!(pending(&s.db, a.who.id, b.who.id).await.unwrap().is_none(), "a week-old request is gone");
            assert_eq!(ask(&s.db, b.who.id, a.who.id).await.unwrap(), Asked::Fresh(pending(&s.db, a.who.id, b.who.id).await.unwrap().unwrap().at), "and the other side may ask fresh");

            let off = crate::test_state(s.db.clone(), config(&["SHIELD_KEYS", "SHIELD_DMS"], "")).await;
            assert_eq!(code(&ask_of(&off, &a, &b).await), StatusCode::NOT_FOUND);
            assert_eq!(code(&cancel_of(&off, &b, &a).await), StatusCode::NOT_FOUND);
            assert_eq!(code(&decline_of(&off, &a, &b).await), StatusCode::NOT_FOUND);
            assert!(shield_seen(&off, &a, &b).await.get("pending").is_none(), "flag off, the thread looks as before");
            gone(&s, &[&a, &b, &c]).await;
        }

        #[tokio::test]
        #[ignore]
        async fn shield_optin_accept_turns_it_on_once_and_it_stays_on() {
            let s = crate::test_state(test_db().await, config(&ALL, "")).await;
            let a = person(&s, "d", true).await;
            let b = person(&s, "e", true).await;
            befriend(&s, &a, &b).await;

            let (status, said) = flip(&s, &b, &a, true).await;
            assert_eq!((status, said["code"].clone()), (StatusCode::CONFLICT, json!("ask_first")));
            assert_eq!(shield_row(&s, &a, &b).await, None);

            body(ask_of(&s, &a, &b).await).await;
            let (status, said) = flip(&s, &b, &a, true).await;
            assert_eq!((status, said["on"].clone(), said["by"].clone()), (StatusCode::OK, json!(true), json!(b.who.name)));
            assert_eq!(shield_row(&s, &a, &b).await, Some(true));
            assert_eq!(notices(&s, &a, &b, "shield_on").await, 1);
            assert_eq!(requests(&s, &a, &b).await, 0, "the request is used up");
            let seen = shield_seen(&s, &a, &b).await;
            assert_eq!((seen["on"].clone(), seen["pending"].clone()), (json!(true), Value::Null));

            let (status, said) = flip(&s, &b, &a, true).await;
            assert_eq!((status, said["on"].clone()), (StatusCode::OK, json!(true)), "accepting twice is the same answer");
            let raced = accept(&s.db, b.who.id, a.who.id, &env(&b, &a), &rand::random::<[u8; 16]>()).await.unwrap();
            assert!(matches!(raced, Accepted::Already { .. }), "{raced:?}");
            assert_eq!(notices(&s, &a, &b, "shield_on").await, 1, "and no second notice");

            let again = ask_of(&s, &a, &b).await.unwrap();
            assert_eq!(again.status(), StatusCode::CONFLICT);
            assert_eq!(body(Ok(again)).await["shield"]["on"], true);

            for (from, to) in [(&a, &b), (&b, &a)] {
                let (status, said) = flip(&s, from, to, false).await;
                assert_eq!((status, said["error"].clone()), (StatusCode::CONFLICT, json!(STAYS_ON)));
            }
            assert_eq!(shield_row(&s, &a, &b).await, Some(true));
            assert_eq!(notices(&s, &a, &b, "shield_off").await, 0);

            let off = crate::test_state(s.db.clone(), config(&["SHIELD_KEYS", "SHIELD_DMS"], "")).await;
            let b_off: ShieldBody = serde_json::from_value(json!({ "on": false, "sealed": env(&a, &b) })).unwrap();
            let (status, Json(said)) = set_shield(State(off.clone()), Name(b.who.name.clone()), Me(Some(a.who.clone())), Ok(Json(b_off))).await.unwrap();
            assert_eq!((status, said["on"].clone()), (StatusCode::OK, json!(false)), "flag off, either side turns it off as before");
            assert_eq!(shield_row(&s, &a, &b).await, Some(false));
            let b_on: ShieldBody = serde_json::from_value(json!({ "on": true, "sealed": env(&a, &b) })).unwrap();
            let (status, _) = set_shield(State(off.clone()), Name(b.who.name.clone()), Me(Some(a.who.clone())), Ok(Json(b_on))).await.unwrap();
            assert_eq!(status, StatusCode::OK, "and on alone");
            assert_eq!(shield_row(&s, &a, &b).await, Some(true));
            gone(&s, &[&a, &b]).await;
        }

        async fn off_of(s: &AppState, from: &Person, to: &Person) -> (StatusCode, Value) {
            let b: ShieldOffBody = serde_json::from_value(json!({ "sealed": env(from, to) })).unwrap();
            match shield_off(State(s.clone()), Name(to.who.name.clone()), Me(Some(from.who.clone())), Ok(Json(b))).await {
                Ok((status, Json(v))) => (status, v),
                Err(e) => (e.status(), json!({ "error": e.message() })),
            }
        }

        #[tokio::test]
        #[ignore]
        async fn shield_optin_settings_turns_one_chat_off_once() {
            let s = crate::test_state(test_db().await, config(&ALL, "")).await;
            let a = person(&s, "j", true).await;
            let b = person(&s, "k", true).await;
            befriend(&s, &a, &b).await;
            body(ask_of(&s, &a, &b).await).await;
            assert_eq!(flip(&s, &b, &a, true).await.0, StatusCode::OK);
            assert_eq!(shield_row(&s, &a, &b).await, Some(true));

            let (status, said) = off_of(&s, &a, &b).await;
            assert_eq!((status, said["on"].clone(), said["by"].clone()), (StatusCode::OK, json!(false), json!(a.who.name)));
            assert_eq!(shield_row(&s, &a, &b).await, Some(false));
            assert_eq!(notices(&s, &a, &b, "shield_off").await, 1);
            let seen = shield_seen(&s, &b, &a).await;
            assert_eq!((seen["on"].clone(), seen["pending"].clone()), (json!(false), Value::Null));

            let (status, said) = off_of(&s, &b, &a).await;
            assert_eq!((status, said["on"].clone()), (StatusCode::OK, json!(false)), "already off is the same answer");
            assert_eq!(notices(&s, &a, &b, "shield_off").await, 1, "and no second notice");

            body(ask_of(&s, &b, &a).await).await;
            assert_eq!(flip(&s, &a, &b, true).await.0, StatusCode::OK, "it can be asked for again");
            assert_eq!(shield_row(&s, &a, &b).await, Some(true));
            gone(&s, &[&a, &b]).await;
        }

        #[tokio::test]
        #[ignore]
        async fn shield_optin_a_legacy_enabled_row_reads_as_on() {
            let s = crate::test_state(test_db().await, config(&ALL, "")).await;
            let a = person(&s, "f", true).await;
            let b = person(&s, "g", true).await;
            befriend(&s, &a, &b).await;
            sqlx::query("INSERT INTO dm_shield (a, b, enabled, changed_by) VALUES (LEAST($1, $2), GREATEST($1, $2), true, $1)").bind(a.who.id).bind(b.who.id).execute(&s.db).await.unwrap();
            for (me, other) in [(&a, &b), (&b, &a)] {
                let seen = shield_seen(&s, me, other).await;
                assert_eq!((seen["on"].clone(), seen["pending"].clone(), seen["optin"].clone()), (json!(true), Value::Null, json!(true)));
            }
            assert_eq!(code(&ask_of(&s, &b, &a).await), StatusCode::CONFLICT, "already on");
            let (status, said) = flip(&s, &b, &a, true).await;
            assert_eq!((status, said["on"].clone()), (StatusCode::OK, json!(true)));
            assert_eq!(notices(&s, &a, &b, "shield_on").await, 0, "no request was needed and nothing was written");
            gone(&s, &[&a, &b]).await;
        }
    }
}
