use sqlx::postgres::PgPool;
use sqlx::{Connection, Executor};

const SCHEMA: &str = include_str!("../schema.sql");

const MIGRATIONS: &[(&str, &str)] = &[
    ("0001-channel-pins", include_str!("../migrations/0001-channel-pins.sql")),
    ("0002-replies", include_str!("../migrations/0002-replies.sql")),
    ("0003-reactions", include_str!("../migrations/0003-reactions.sql")),
    ("0004-voice-channels", include_str!("../migrations/0004-voice-channels.sql")),
    ("0005-voice-for-every-group", include_str!("../migrations/0005-voice-for-every-group.sql")),
    ("0006-channel-home", include_str!("../migrations/0006-channel-home.sql")),
    ("0007-jannies", include_str!("../migrations/0007-jannies.sql")),
    ("0008-oauth-identity-shown", include_str!("../migrations/0008-oauth-identity-shown.sql")),
    ("0009-chat-welcome", include_str!("../migrations/0009-chat-welcome.sql")),
    ("0010-timeout-reason", include_str!("../migrations/0010-timeout-reason.sql")),
    ("0011-group-emotes", include_str!("../migrations/0011-group-emotes.sql")),
    ("0012-chat-videos", include_str!("../migrations/0012-chat-videos.sql")),
    ("0013-media-context", include_str!("../migrations/0013-media-context.sql")),
    ("0014-stream-analytics", include_str!("../migrations/0014-stream-analytics.sql")),
    ("0015-image-moderation", include_str!("../migrations/0015-image-moderation.sql")),
    ("0016-people-index", include_str!("../migrations/0016-people-index.sql")),
    ("0017-test-streamers", include_str!("../migrations/0017-test-streamers.sql")),
    ("0018-mentions", include_str!("../migrations/0018-mentions.sql")),
    ("0019-chat-audio", include_str!("../migrations/0019-chat-audio.sql")),
    ("0020-dm-calls", include_str!("../migrations/0020-dm-calls.sql")),
    ("0021-chat-audio-peaks", include_str!("../migrations/0021-chat-audio-peaks.sql")),
    ("0022-about-blocks", include_str!("../migrations/0022-about-blocks.sql")),
    ("0023-link-embeds", include_str!("../migrations/0023-link-embeds.sql")),
    ("0024-stream-destinations", include_str!("../migrations/0024-stream-destinations.sql")),
    ("0025-one-owner-per-stream-account", include_str!("../migrations/0025-one-owner-per-stream-account.sql")),
    ("0026-one-destination-per-platform", include_str!("../migrations/0026-one-destination-per-platform.sql")),
    ("0027-youtube-destinations", include_str!("../migrations/0027-youtube-destinations.sql")),
    ("0028-external-chat", include_str!("../migrations/0028-external-chat.sql")),
    ("0029-guest-bans", include_str!("../migrations/0029-guest-bans.sql")),
    ("0030-fleet-audit", include_str!("../migrations/0030-fleet-audit.sql")),
    ("0031-group-favorites", include_str!("../migrations/0031-group-favorites.sql")),
    ("0032-chat-video-size", include_str!("../migrations/0032-chat-video-size.sql")),
    ("0033-custom-avatar-kept", include_str!("../migrations/0033-custom-avatar-kept.sql")),
    ("0034-group-text-color", include_str!("../migrations/0034-group-text-color.sql")),
    ("0035-dm-mascot", include_str!("../migrations/0035-dm-mascot.sql")),
    ("0036-group-tab-title", include_str!("../migrations/0036-group-tab-title.sql")),
    ("0037-groups-cap", include_str!("../migrations/0037-groups-cap.sql")),
    ("0038-chat-mode-followers-1h", include_str!("../migrations/0038-chat-mode-followers-1h.sql")),
    ("0039-group-renamed-at", include_str!("../migrations/0039-group-renamed-at.sql")),
    ("0040-group-slugs", include_str!("../migrations/0040-group-slugs.sql")),
    ("0041-shield-keys", include_str!("../migrations/0041-shield-keys.sql")),
    ("0042-shield-dms", include_str!("../migrations/0042-shield-dms.sql")),
    ("0043-shield-blobs", include_str!("../migrations/0043-shield-blobs.sql")),
    ("0044-shield-groups", include_str!("../migrations/0044-shield-groups.sql")),
    ("0045-admin-accounts", include_str!("../migrations/0045-admin-accounts.sql")),
    ("0046-shield-blobs-gone", include_str!("../migrations/0046-shield-blobs-gone.sql")),
    ("0047-shield-passkeys", include_str!("../migrations/0047-shield-passkeys.sql")),
    ("0048-shield-optin", include_str!("../migrations/0048-shield-optin.sql")),
    ("0049-deploy-log", include_str!("../migrations/0049-deploy-log.sql")),
    ("0050-passkey-logins", include_str!("../migrations/0050-passkey-logins.sql")),
];

pub(crate) async fn ensure(db: &PgPool) -> anyhow::Result<()> {
    let mut conn = db.acquire().await?;
    conn.execute("SELECT pg_advisory_lock(839201)").await?;
    let applied = apply(&mut conn).await;
    let unlocked = conn.execute("SELECT pg_advisory_unlock(839201)").await;
    applied?;
    unlocked?;
    Ok(())
}

pub(crate) const WAIT_FOR_MIGRATIONS: std::time::Duration = std::time::Duration::from_secs(60);
const WAIT_STEP: std::time::Duration = std::time::Duration::from_secs(1);

fn missing(done: &[String]) -> Vec<&'static str> {
    MIGRATIONS.iter().map(|(name, _)| *name).filter(|name| !done.iter().any(|d| d == name)).collect()
}

pub(crate) async fn wait_for_migrations(db: &PgPool, limit: std::time::Duration) -> bool {
    let deadline = tokio::time::Instant::now() + limit;
    let mut told = false;
    loop {
        let left = match sqlx::query_scalar::<_, String>("SELECT name FROM schema_migrations").fetch_all(db).await {
            Ok(done) => missing(&done),
            Err(_) => MIGRATIONS.iter().map(|(name, _)| *name).collect(),
        };
        if left.is_empty() {
            if told {
                log::info!("every migration this build knows is applied");
            }
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            log::warn!("starting anyway after {}s: the database is still missing migration(s) {}. an api on this build applies them", limit.as_secs(), left.join(", "));
            return false;
        }
        if !told {
            log::info!("waiting up to {}s for an api to apply migration(s) {}", limit.as_secs(), left.join(", "));
            told = true;
        }
        tokio::time::sleep(WAIT_STEP).await;
    }
}

async fn apply(conn: &mut sqlx::PgConnection) -> anyhow::Result<()> {
    let there: bool =
        sqlx::query_scalar("SELECT to_regclass('public.streamers') IS NOT NULL").fetch_one(&mut *conn).await?;
    if !there {
        let mut tx = conn.begin().await?;
        tx.execute(SCHEMA).await.map_err(|e| anyhow::anyhow!("schema.sql: {e}"))?;
        tx.commit().await?;
        log::info!("empty database: schema.sql applied");
    }
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now() NOT NULL)",
    )
    .await?;
    let done: Vec<String> = sqlx::query_scalar("SELECT name FROM schema_migrations").fetch_all(&mut *conn).await?;
    for (name, sql) in MIGRATIONS {
        if done.iter().any(|d| d == name) {
            continue;
        }
        let mut tx = conn.begin().await?;
        tx.execute(*sql).await.map_err(|e| anyhow::anyhow!("migration {name}: {e}"))?;
        sqlx::query("INSERT INTO schema_migrations (name) VALUES ($1)").bind(*name).execute(&mut *tx).await?;
        tx.commit().await?;
        log::info!("migration {name} applied");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_schema_makes_the_table_it_is_checked_by() {
        assert!(SCHEMA.contains("CREATE TABLE streamers ("));
    }

    #[test]
    fn missing_names_what_the_database_has_not_applied() {
        let all: Vec<String> = MIGRATIONS.iter().map(|(n, _)| (*n).to_owned()).collect();
        assert!(missing(&all).is_empty());
        let mut extra = all.clone();
        extra.push("9999-from-a-newer-build".into());
        assert!(missing(&extra).is_empty(), "a migration this build doesn't know is no reason to wait");
        let last = MIGRATIONS.last().unwrap().0;
        assert_eq!(missing(&all[..all.len() - 1]), vec![last]);
        assert_eq!(missing(&[]).len(), MIGRATIONS.len());
    }

    #[tokio::test]
    #[ignore]
    async fn a_migrated_database_is_waited_for_not_at_all() {
        let pool = crate::auth::tests::test_db().await;
        let started = std::time::Instant::now();
        assert!(wait_for_migrations(&pool, std::time::Duration::from_secs(5)).await);
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn migrations_are_numbered_in_order_and_named_once() {
        let names: Vec<&str> = MIGRATIONS.iter().map(|(n, _)| *n).collect();
        let mut sorted = names.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(names, sorted, "MIGRATIONS must be in name order with no repeats");
        for n in names {
            assert!(n.len() > 5 && n[..4].bytes().all(|b| b.is_ascii_digit()) && &n[4..5] == "-", "{n}: NNNN-what");
        }
    }
}
