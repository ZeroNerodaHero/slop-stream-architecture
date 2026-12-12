use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::auth::{Account, Me};
use crate::shield::{current_key, fixed, gate, hex_prefix, no_store, MAX_PASSKEYS};
use crate::{ApiError, AppState};

const HOUR_SECS: i64 = 60 * 60;
const DAY_SECS: i64 = 24 * HOUR_SECS;
const GETS_PER_HOUR: i64 = 120;
const CHANGES_PER_DAY: i64 = 10;
const USED_PER_HOUR: i64 = 60;
const LABEL_CHARS: usize = 40;
const TRANSPORTS: [&str; 6] = ["internal", "hybrid", "usb", "nfc", "ble", "smart-card"];

fn bad(why: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, why.to_string())
}

fn gone() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "not found")
}

fn bare(status: StatusCode) -> Response {
    let mut r = status.into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    r
}

fn allowed(s: &AppState, me: Option<Account>) -> Result<Account, ApiError> {
    gate(s, me, s.shield.keys && s.shield.passkeys)
}

pub(crate) fn clean_label(raw: &str) -> Option<String> {
    let kept: String = raw.chars().filter(|c| !c.is_control()).collect();
    let trimmed = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(LABEL_CHARS).collect::<String>().trim_end().to_string())
}

pub(crate) fn clean_transports(raw: &[String]) -> Option<Vec<String>> {
    if raw.len() > TRANSPORTS.len() {
        return None;
    }
    let mut out: Vec<String> = Vec::with_capacity(raw.len());
    for t in raw {
        if !TRANSPORTS.contains(&t.as_str()) {
            return None;
        }
        if !out.contains(t) {
            out.push(t.clone());
        }
    }
    Some(out)
}

pub(crate) fn cred_hash(cred_id: &[u8]) -> [u8; 32] {
    Sha256::digest(cred_id).into()
}

fn cred_param(cred: &str) -> Result<[u8; 32], ApiError> {
    fixed::<32>("cred", cred).map_err(|_| gone())
}

type Row = (Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, Vec<u8>, String, Option<Vec<u8>>, Vec<String>, DateTime<Utc>, Option<DateTime<Utc>>);

const COLUMNS: &str = "cred_hash, cred_id, prf_salt, kid, iv, ct, label, aaguid, transports, created_at, last_used_at";

fn row_json((cred_hash, cred_id, prf_salt, kid, iv, ct, label, aaguid, transports, created_at, last_used_at): Row) -> Value {
    json!({
        "cred_hash": B64U.encode(cred_hash),
        "cred_id": B64U.encode(cred_id),
        "prf_salt": B64U.encode(prf_salt),
        "kid": B64U.encode(kid),
        "iv": B64U.encode(iv),
        "ct": B64U.encode(ct),
        "label": label,
        "aaguid": aaguid.map(|a| B64U.encode(a)),
        "transports": transports,
        "created_at": created_at.timestamp_millis(),
        "last_used_at": last_used_at.map(|t| t.timestamp_millis()),
    })
}

async fn tell(s: &AppState, me: &Account, what: &str, label: &str, hash: &[u8]) {
    log::info!("{}: shield passkey {what} ({})", me.name, hex_prefix(hash));
    crate::presence::publish_shield_unlock(&mut s.redis.clone(), &me.name, "passkeys").await;
    crate::notify::shield_notice(s, me, &format!("passkey {what} · {label}")).await;
}

async fn list(State(s): State<AppState>, Me(me): Me) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    crate::auth::limit(&s, &format!("rl:shieldpk:get:{}", me.id), HOUR_SECS, GETS_PER_HOUR, "too many passkey checks. try later").await?;
    let rows: Vec<Row> = sqlx::query_as(&format!("SELECT {COLUMNS} FROM shield_passkeys WHERE user_id = $1 ORDER BY created_at"))
        .bind(me.id)
        .fetch_all(&s.db)
        .await?;
    Ok(no_store(json!({ "passkeys": rows.into_iter().map(row_json).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddBody {
    cred_id: String,
    prf_salt: String,
    kid: String,
    iv: String,
    ct: String,
    label: String,
    #[serde(default)]
    aaguid: Option<String>,
    #[serde(default)]
    transports: Option<Vec<String>>,
}

pub(crate) struct NewPasskey {
    pub(crate) cred_hash: [u8; 32],
    pub(crate) cred_id: Vec<u8>,
    pub(crate) prf_salt: [u8; 32],
    pub(crate) kid: [u8; 16],
    pub(crate) iv: [u8; 12],
    pub(crate) ct: [u8; 80],
    pub(crate) label: String,
    pub(crate) aaguid: Option<[u8; 16]>,
    pub(crate) transports: Vec<String>,
}

fn check_add(body: &AddBody) -> Result<NewPasskey, ApiError> {
    let cred_id = B64U.decode(body.cred_id.trim()).map_err(|_| bad("bad cred_id"))?;
    if !(16..=1023).contains(&cred_id.len()) {
        return Err(bad("bad cred_id"));
    }
    let aaguid = match body.aaguid.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
        Some(a) => Some(fixed::<16>("aaguid", a)?),
        None => None,
    };
    Ok(NewPasskey {
        cred_hash: cred_hash(&cred_id),
        prf_salt: fixed("prf_salt", &body.prf_salt)?,
        kid: fixed("kid", &body.kid)?,
        iv: fixed("iv", &body.iv)?,
        ct: fixed("ct", &body.ct)?,
        label: clean_label(&body.label).ok_or_else(|| bad("bad label"))?,
        aaguid,
        transports: clean_transports(body.transports.as_deref().unwrap_or_default()).ok_or_else(|| bad("bad transports"))?,
        cred_id,
    })
}

async fn add(State(s): State<AppState>, Me(me): Me, body: Result<Json<AddBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let Json(body) = body?;
    let new = check_add(&body)?;
    let current = current_key(&s.db, me.id).await?;
    if current.as_ref().map(|(kid, _, _)| kid.as_slice()) != Some(&new.kid[..]) {
        return Err(ApiError::new(StatusCode::CONFLICT, "keys changed"));
    }
    crate::auth::limit(&s, &format!("rl:shieldpk:{}", me.id), DAY_SECS, CHANGES_PER_DAY, "too many passkey changes today").await?;
    let mut tx = s.db.begin().await?;
    let _held: Option<Uuid> = sqlx::query_scalar("SELECT id FROM streamers WHERE id = $1 FOR UPDATE").bind(me.id).fetch_optional(&mut *tx).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM shield_passkeys WHERE user_id = $1").bind(me.id).fetch_one(&mut *tx).await?;
    if count >= MAX_PASSKEYS {
        return Err(bad("too many passkeys"));
    }
    let row: Option<Row> = sqlx::query_as(&format!(
        "INSERT INTO shield_passkeys (cred_hash, user_id, cred_id, prf_salt, kid, iv, ct, label, aaguid, transports)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (cred_hash) DO NOTHING
         RETURNING {COLUMNS}"
    ))
    .bind(&new.cred_hash[..])
    .bind(me.id)
    .bind(&new.cred_id)
    .bind(&new.prf_salt[..])
    .bind(&new.kid[..])
    .bind(&new.iv[..])
    .bind(&new.ct[..])
    .bind(&new.label)
    .bind(new.aaguid.as_ref().map(|a| a.to_vec()))
    .bind(&new.transports)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Err(ApiError::new(StatusCode::CONFLICT, "already added")) };
    tx.commit().await?;
    tell(&s, &me, "added", &new.label, &new.cred_hash).await;
    let mut r = no_store(json!({ "passkey": row_json(row) }));
    *r.status_mut() = StatusCode::CREATED;
    Ok(r)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameBody {
    label: String,
}

async fn rename(State(s): State<AppState>, Me(me): Me, Path(cred): Path<String>, body: Result<Json<RenameBody>, JsonRejection>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let hash = cred_param(&cred)?;
    let Json(body) = body?;
    let label = clean_label(&body.label).ok_or_else(|| bad("bad label"))?;
    let row: Option<Row> = sqlx::query_as(&format!("UPDATE shield_passkeys SET label = $3 WHERE cred_hash = $1 AND user_id = $2 RETURNING {COLUMNS}"))
        .bind(&hash[..])
        .bind(me.id)
        .bind(&label)
        .fetch_optional(&s.db)
        .await?;
    let row = row.ok_or_else(gone)?;
    crate::presence::publish_shield_unlock(&mut s.redis.clone(), &me.name, "passkeys").await;
    Ok(no_store(json!({ "passkey": row_json(row) })))
}

async fn used(State(s): State<AppState>, Me(me): Me, Path(cred): Path<String>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let hash = cred_param(&cred)?;
    crate::auth::limit(&s, &format!("rl:shieldpk:used:{}", me.id), HOUR_SECS, USED_PER_HOUR, "too many unlocks. try later").await?;
    let done = sqlx::query("UPDATE shield_passkeys SET last_used_at = now() WHERE cred_hash = $1 AND user_id = $2")
        .bind(&hash[..])
        .bind(me.id)
        .execute(&s.db)
        .await?
        .rows_affected();
    if done == 0 {
        return Err(gone());
    }
    Ok(bare(StatusCode::NO_CONTENT))
}

async fn remove(State(s): State<AppState>, Me(me): Me, Path(cred): Path<String>) -> Result<Response, ApiError> {
    let me = allowed(&s, me)?;
    let hash = cred_param(&cred)?;
    crate::auth::limit(&s, &format!("rl:shieldpk:{}", me.id), DAY_SECS, CHANGES_PER_DAY, "too many passkey changes today").await?;
    let mut tx = s.db.begin().await?;
    let label: Option<String> = sqlx::query_scalar("DELETE FROM shield_passkeys WHERE cred_hash = $1 AND user_id = $2 RETURNING label")
        .bind(&hash[..])
        .bind(me.id)
        .fetch_optional(&mut *tx)
        .await?;
    let label = label.ok_or_else(gone)?;
    crate::passkey_login::drop_logins(&mut tx, me.id, &[hash.to_vec()]).await?;
    tx.commit().await?;
    tell(&s, &me, "removed", &label, &hash).await;
    Ok(bare(StatusCode::NO_CONTENT))
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/shield/passkeys", get(list).post(add))
        .route("/api/shield/passkeys/{cred}", axum::routing::patch(rename).delete(remove))
        .route("/api/shield/passkeys/{cred}/used", post(used))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> AddBody {
        AddBody {
            cred_id: B64U.encode([0xc1u8; 20]),
            prf_salt: B64U.encode([0x51u8; 32]),
            kid: "zTQyo7WPvTfEMT3f0EFUMQ".into(),
            iv: B64U.encode([7u8; 12]),
            ct: B64U.encode([1u8; 80]),
            label: "iCloud Keychain · Safari on iPhone".into(),
            aaguid: None,
            transports: Some(vec!["internal".into(), "hybrid".into()]),
        }
    }

    #[test]
    fn the_cred_hash_is_computed_from_the_cred_id() {
        let new = check_add(&body()).unwrap();
        assert_eq!(new.cred_hash.iter().map(|b| format!("{b:02x}")).collect::<String>(), "dd9a0759b2330fd0f437ac4b8927382e2ea7c57c374b89009b140f400906bbb5");
    }

    #[test]
    fn lengths_match_the_table() {
        let mut short_ct = body();
        short_ct.ct = B64U.encode([1u8; 79]);
        assert!(check_add(&short_ct).is_err());
        let mut short_cred = body();
        short_cred.cred_id = B64U.encode([1u8; 15]);
        assert!(check_add(&short_cred).is_err());
        let mut long_cred = body();
        long_cred.cred_id = B64U.encode(vec![1u8; 1024]);
        assert!(check_add(&long_cred).is_err());
        let mut salt = body();
        salt.prf_salt = B64U.encode([1u8; 31]);
        assert!(check_add(&salt).is_err());
        let mut aaguid = body();
        aaguid.aaguid = Some(B64U.encode([1u8; 15]));
        assert!(check_add(&aaguid).is_err());
        aaguid.aaguid = Some(B64U.encode([1u8; 16]));
        assert!(check_add(&aaguid).is_ok());
    }

    #[test]
    fn labels_are_trimmed_and_stripped_of_control_characters() {
        assert_eq!(clean_label("  my\u{0007} key\n "), Some("my key".to_string()));
        assert_eq!(clean_label("\u{0000}\t "), None);
        assert_eq!(clean_label(&"x".repeat(80)).map(|l| l.chars().count()), Some(40));
    }

    #[test]
    fn transports_are_a_known_subset() {
        assert_eq!(clean_transports(&["usb".into(), "usb".into()]), Some(vec!["usb".to_string()]));
        assert_eq!(clean_transports(&["carrier-pigeon".into()]), None);
        assert_eq!(clean_transports(&vec!["usb".to_string(); 7]), None);
        assert_eq!(clean_transports(&[]), Some(vec![]));
    }

    mod db {
        use super::*;
        use crate::auth::tests::{row, test_db};
        use crate::shield::{binding_transcript, kid_of, Config};
        use ed25519_dalek::{Signer, SigningKey};

        fn config(on: bool) -> Config {
            Config::from_vars(move |k| (k == "SHIELD_KEYS" || (on && k == "SHIELD_PASSKEYS")).then(|| "1".to_string()))
        }

        async fn person(s: &AppState, tag: &str) -> Account {
            let name = format!("spk{tag}{}{}", std::process::id(), rand::random::<u16>());
            Account { id: row(&s.db, &name, Some("h")).await, name }
        }

        fn key_body(me: &Account, created_ms: i64) -> ([u8; 16], Value) {
            let sk = SigningKey::from_bytes(&rand::random());
            let ed = sk.verifying_key().to_bytes();
            let mut x: [u8; 32] = rand::random();
            x[0] |= 0x40;
            let kid = kid_of(&ed, &x);
            let sig = sk.sign(&binding_transcript(me.id, &x, &ed, created_ms));
            (kid, json!({ "kid": B64U.encode(kid), "x25519": B64U.encode(x), "ed25519": B64U.encode(ed), "binding_sig": B64U.encode(sig.to_bytes()), "created_ms": created_ms }))
        }

        async fn set_keys(s: &AppState, me: &Account) -> [u8; 16] {
            let (kid, body) = key_body(me, chrono::Utc::now().timestamp_millis());
            crate::shield::put_keys(State(s.clone()), Me(Some(me.clone())), Ok(Json(serde_json::from_value(body).unwrap()))).await.unwrap();
            kid
        }

        fn add_body(kid: &[u8; 16], n: u8) -> AddBody {
            with_cred(kid, n, rand::random::<[u8; 24]>().to_vec())
        }

        fn hash_of(body: &AddBody) -> String {
            B64U.encode(cred_hash(&B64U.decode(&body.cred_id).unwrap()))
        }

        fn with_cred(kid: &[u8; 16], n: u8, cred: Vec<u8>) -> AddBody {
            AddBody {
                cred_id: B64U.encode(cred),
                prf_salt: B64U.encode(rand::random::<[u8; 32]>()),
                kid: B64U.encode(kid),
                iv: B64U.encode([7u8; 12]),
                ct: B64U.encode(&rand::random::<[u8; 32]>().repeat(3)[..80]),
                label: format!("key {n}"),
                aaguid: None,
                transports: Some(vec!["internal".into()]),
            }
        }

        fn status(r: &Result<Response, ApiError>) -> StatusCode {
            match r {
                Ok(r) => r.status(),
                Err(e) => e.status(),
            }
        }

        async fn json_of(r: Response) -> Value {
            let bytes = axum::body::to_bytes(r.into_body(), 1 << 20).await.unwrap();
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        }

        async fn count(s: &AppState, me: &Account) -> i64 {
            sqlx::query_scalar("SELECT count(*) FROM shield_passkeys WHERE user_id = $1").bind(me.id).fetch_one(&s.db).await.unwrap()
        }

        async fn clear_buckets(s: &AppState, me: &Account) {
            for k in [format!("rl:shieldpk:{}", me.id), format!("rl:shieldpk:get:{}", me.id), format!("rl:shieldkeys:{}", me.id)] {
                let () = redis::cmd("DEL").arg(k).query_async(&mut s.redis.clone()).await.unwrap();
            }
        }

        #[tokio::test]
        #[ignore]
        async fn shield_passkeys_i22_i23_crud_ownership_cap_duplicate_and_stale_kid() {
            let s = crate::test_state(test_db().await, config(true)).await;
            let me = person(&s, "a").await;
            let other = person(&s, "b").await;
            clear_buckets(&s, &me).await;
            let kid = set_keys(&s, &me).await;
            let first = add_body(&kid, 1);
            let raw = B64U.decode(&first.cred_id).unwrap();
            let want = hash_of(&first);
            let made = add(State(s.clone()), Me(Some(me.clone())), Ok(Json(first))).await.unwrap();
            assert_eq!(made.status(), StatusCode::CREATED);
            let made = json_of(made).await;
            let cred = made["passkey"]["cred_hash"].as_str().unwrap().to_string();
            assert_eq!(cred, want, "the cred hash is computed server-side");
            let listed = list(State(s.clone()), Me(Some(me.clone()))).await.unwrap();
            assert_eq!(listed.headers().get(header::CACHE_CONTROL).and_then(|v| v.to_str().ok()), Some("private, no-store"));
            assert_eq!(json_of(listed).await["passkeys"].as_array().unwrap().len(), 1);
            let renamed = rename(State(s.clone()), Me(Some(me.clone())), Path(cred.clone()), Ok(Json(RenameBody { label: " my\u{7} phone ".into() }))).await.unwrap();
            assert_eq!(json_of(renamed).await["passkey"]["label"], "my phone");
            assert_eq!(status(&remove(State(s.clone()), Me(Some(other.clone())), Path(cred.clone())).await), StatusCode::NOT_FOUND);
            assert_eq!(status(&rename(State(s.clone()), Me(Some(other.clone())), Path(cred.clone()), Ok(Json(RenameBody { label: "x".into() }))).await), StatusCode::NOT_FOUND);
            assert_eq!(status(&used(State(s.clone()), Me(Some(other.clone())), Path(cred.clone())).await), StatusCode::NOT_FOUND);
            let dup = add(State(s.clone()), Me(Some(me.clone())), Ok(Json(with_cred(&kid, 1, raw)))).await;
            assert_eq!((status(&dup), dup.unwrap_err().message().to_string()), (StatusCode::CONFLICT, "already added".to_string()));
            let stale = add(State(s.clone()), Me(Some(me.clone())), Ok(Json(add_body(&rand::random(), 2)))).await;
            assert_eq!((status(&stale), stale.unwrap_err().message().to_string()), (StatusCode::CONFLICT, "keys changed".to_string()));
            clear_buckets(&s, &me).await;
            for n in 2..=10 {
                add(State(s.clone()), Me(Some(me.clone())), Ok(Json(add_body(&kid, n)))).await.unwrap();
            }
            let eleventh = add(State(s.clone()), Me(Some(me.clone())), Ok(Json(add_body(&kid, 11)))).await;
            assert_eq!((status(&eleventh), eleventh.unwrap_err().message().to_string()), (StatusCode::BAD_REQUEST, "too many passkeys".to_string()));
            assert_eq!(count(&s, &me).await, 10);
            clear_buckets(&s, &me).await;
            assert_eq!(remove(State(s.clone()), Me(Some(me.clone())), Path(cred.clone())).await.unwrap().status(), StatusCode::NO_CONTENT);
            assert_eq!(status(&remove(State(s.clone()), Me(Some(me.clone())), Path(cred.clone())).await), StatusCode::NOT_FOUND);
            sqlx::query("DELETE FROM streamers WHERE id = ANY($1)").bind(vec![me.id, other.id]).execute(&s.db).await.unwrap();
        }

        #[tokio::test]
        #[ignore]
        async fn shield_passkeys_i24_key_change_turn_off_and_flags_off() {
            let s = crate::test_state(test_db().await, config(true)).await;
            let me = person(&s, "c").await;
            clear_buckets(&s, &me).await;
            let old = set_keys(&s, &me).await;
            add(State(s.clone()), Me(Some(me.clone())), Ok(Json(add_body(&old, 1)))).await.unwrap();
            add(State(s.clone()), Me(Some(me.clone())), Ok(Json(add_body(&old, 2)))).await.unwrap();
            let new = set_keys(&s, &me).await;
            assert_eq!(count(&s, &me).await, 0, "a key change drops the old kid's rows");
            let third = add_body(&new, 3);
            let third_hash = hash_of(&third);
            add(State(s.clone()), Me(Some(me.clone())), Ok(Json(third))).await.unwrap();

            let off = crate::test_state(s.db.clone(), config(false)).await;
            assert_eq!(status(&list(State(off.clone()), Me(Some(me.clone()))).await), StatusCode::NOT_FOUND);
            assert_eq!(status(&add(State(off.clone()), Me(Some(me.clone())), Ok(Json(add_body(&new, 4)))).await), StatusCode::NOT_FOUND);
            assert_eq!(status(&remove(State(off.clone()), Me(Some(me.clone())), Path(third_hash)).await), StatusCode::NOT_FOUND);
            assert_eq!(count(&s, &me).await, 1, "flags off never deletes rows");

            crate::shield::delete_keys(State(s.clone()), Me(Some(me.clone()))).await.unwrap();
            assert_eq!(count(&s, &me).await, 0, "turning off drops every row");
            sqlx::query("DELETE FROM streamers WHERE id = $1").bind(me.id).execute(&s.db).await.unwrap();
        }

        #[tokio::test]
        #[ignore]
        async fn shield_passkeys_i27_notifications_hold_no_blob_and_buckets_say_429() {
            let s = crate::test_state(test_db().await, config(true)).await;
            let me = person(&s, "d").await;
            clear_buckets(&s, &me).await;
            let kid = set_keys(&s, &me).await;
            let body = add_body(&kid, 5);
            let ct = body.ct.clone();
            let salt = body.prf_salt.clone();
            let hash = hash_of(&body);
            add(State(s.clone()), Me(Some(me.clone())), Ok(Json(body))).await.unwrap();
            remove(State(s.clone()), Me(Some(me.clone())), Path(hash)).await.unwrap();
            let notes: Vec<String> = sqlx::query_scalar("SELECT text FROM notifications WHERE user_id = $1 AND kind = 'shield' ORDER BY id").bind(me.id).fetch_all(&s.db).await.unwrap();
            assert_eq!(notes, vec!["passkey added · key 5".to_string(), "passkey removed · key 5".to_string()]);
            assert!(notes.iter().all(|n| !n.contains(&ct) && !n.contains(&salt)));
            let mut limited = None;
            for _ in 0..=GETS_PER_HOUR {
                let r = list(State(s.clone()), Me(Some(me.clone()))).await;
                if status(&r) == StatusCode::TOO_MANY_REQUESTS {
                    limited = r.err();
                    break;
                }
            }
            let limited = limited.expect("the read bucket never said 429").into_response();
            assert!(limited.headers().get(header::RETRY_AFTER).is_some());
            let mut changes = None;
            for n in 0..=CHANGES_PER_DAY {
                let r = add(State(s.clone()), Me(Some(me.clone())), Ok(Json(add_body(&kid, 40 + n as u8)))).await;
                if status(&r) == StatusCode::TOO_MANY_REQUESTS {
                    changes = Some(());
                    break;
                }
            }
            assert!(changes.is_some(), "the change bucket never said 429");
            clear_buckets(&s, &me).await;
            sqlx::query("DELETE FROM streamers WHERE id = $1").bind(me.id).execute(&s.db).await.unwrap();
        }
    }
}
