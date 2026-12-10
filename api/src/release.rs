use std::path::Path;

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;

const MAX_SUBJECT: usize = 200;
const MAX_DEPLOYER: usize = 64;

pub(crate) async fn current(db: &PgPool) -> Result<Option<(String, DateTime<Utc>)>, sqlx::Error> {
    sqlx::query_as("SELECT release, deployed_at FROM deploys ORDER BY id DESC LIMIT 1").fetch_optional(db).await
}

pub(crate) fn clean(v: &str, max: usize) -> String {
    let one_line: String = v.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    one_line.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

pub(crate) fn build_ok(b: &str) -> bool {
    !b.is_empty() && b.len() <= 40 && b.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

pub(crate) fn pages_build(dir: &Path) -> String {
    let Ok(bytes) = std::fs::read(dir.join("version.json")) else { return String::new() };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return String::new() };
    v.get("build").and_then(|b| b.as_str()).filter(|b| build_ok(b)).unwrap_or_default().to_owned()
}

pub(crate) fn pr_of(subject: &str) -> Option<u32> {
    let s = subject.trim();
    let digits = |t: &str| -> Option<u32> {
        let n: String = t.chars().take_while(char::is_ascii_digit).collect();
        (!n.is_empty() && n.len() <= 7).then(|| n.parse().ok()).flatten()
    };
    if let Some(rest) = s.strip_prefix("Merge pull request #") {
        return digits(rest);
    }
    let open = s.strip_suffix(')')?.rfind("(#")?;
    let inner = &s[open + 2..s.len() - 1];
    digits(inner).filter(|_| inner.bytes().all(|c| c.is_ascii_digit()))
}

pub(crate) async fn record(db: &PgPool, version: &str, commit: &str) -> anyhow::Result<()> {
    let version = version.trim();
    anyhow::ensure!(
        !version.is_empty() && version.len() <= 64 && version.chars().all(|c| c.is_ascii_graphic()),
        "bad version: one short word, like v12"
    );
    let commit = commit.trim();
    anyhow::ensure!(commit.len() <= 64 && commit.chars().all(|c| c.is_ascii_hexdigit()), "bad commit: hex, or nothing");
    let subject = clean(&std::env::var("DEPLOY_SUBJECT").unwrap_or_default(), MAX_SUBJECT);
    let by = clean(&std::env::var("DEPLOYED_BY").unwrap_or_default(), MAX_DEPLOYER);
    let build = pages_build(Path::new(&std::env::var("PAGES_DIR").unwrap_or_else(|_| "/srv".into())));
    sqlx::query("INSERT INTO deploys (release, commit, subject, deployed_by, build) VALUES ($1, $2, $3, $4, $5)")
        .bind(version)
        .bind(commit)
        .bind(&subject)
        .bind(&by)
        .bind(&build)
        .execute(db)
        .await?;
    println!("{version}");
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct Deploy {
    pub(crate) id: i64,
    pub(crate) release: String,
    pub(crate) commit: String,
    pub(crate) subject: String,
    pub(crate) pr: Option<u32>,
    pub(crate) deployed_by: String,
    pub(crate) build: String,
    pub(crate) deployed_at: DateTime<Utc>,
}

pub(crate) async fn list(db: &PgPool, limit: i64, after: i64) -> Result<Vec<Deploy>, sqlx::Error> {
    let rows: Vec<(i64, String, String, String, String, String, DateTime<Utc>)> =
        sqlx::query_as("SELECT id, release, commit, subject, deployed_by, build, deployed_at FROM deploys WHERE id > $2 ORDER BY id DESC LIMIT $1")
            .bind(limit)
            .bind(after)
            .fetch_all(db)
            .await?;
    Ok(rows
        .into_iter()
        .map(|(id, release, commit, subject, deployed_by, build, deployed_at)| Deploy { id, pr: pr_of(&subject), release, commit, subject, deployed_by, build, deployed_at })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pr_number_comes_from_a_squash_or_a_merge_subject() {
        assert_eq!(pr_of("stats: replica cards and a version sha on every container (#583)"), Some(583));
        assert_eq!(pr_of("Merge pull request #748 from ZeroNerodaHero/fix/about-phone-same"), Some(748));
        assert_eq!(pr_of("  fix the thing (#12)  "), Some(12));
        assert_eq!(pr_of("Merge remote-tracking branch 'origin/main' into fix/about"), None);
        assert_eq!(pr_of("closes (#12) in the middle"), None);
        assert_eq!(pr_of("weird (#12a)"), None);
        assert_eq!(pr_of("(#)"), None);
        assert_eq!(pr_of(""), None);
    }

    #[test]
    fn a_deployer_and_a_subject_are_one_short_line() {
        assert_eq!(clean("  billy\n\tnode  ", 64), "billy node");
        assert_eq!(clean(&"x".repeat(300), MAX_SUBJECT).len(), MAX_SUBJECT);
        assert_eq!(clean("é".repeat(80).as_str(), MAX_DEPLOYER).chars().count(), MAX_DEPLOYER);
        assert_eq!(clean("\u{1b}[31mred", 64), "[31mred");
    }

    #[test]
    fn the_frontend_build_is_read_from_its_version_file() {
        let dir = std::env::temp_dir().join(format!("pages-build-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(pages_build(&dir), "");
        std::fs::write(dir.join("version.json"), "{\"build\":\"aa18f3d\"}\n").unwrap();
        assert_eq!(pages_build(&dir), "aa18f3d");
        std::fs::write(dir.join("version.json"), "{\"build\":\"../../etc\"}").unwrap();
        assert_eq!(pages_build(&dir), "");
        std::fs::write(dir.join("version.json"), "not json").unwrap();
        assert_eq!(pages_build(&dir), "");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn a_deploy_is_listed_newest_first_with_its_pr_and_who() {
        let pool = crate::auth::tests::test_db().await;
        let run = format!("v9{}", std::process::id() % 100000);
        sqlx::query("INSERT INTO deploys (release, commit, subject, deployed_by, build) VALUES ($1, 'abc1234', 'x: y (#77)', 'billy', 'abc1234')")
            .bind(&run)
            .execute(&pool)
            .await
            .unwrap();
        let rows = list(&pool, 5, 0).await.unwrap();
        let mine = rows.iter().find(|d| d.release == run).expect("the row");
        assert_eq!((mine.pr, mine.deployed_by.as_str(), mine.build.as_str()), (Some(77), "billy", "abc1234"));
        assert!(rows.windows(2).all(|w| w[0].id > w[1].id));
        assert!(list(&pool, 5, mine.id).await.unwrap().is_empty());
        let before = list(&pool, 5, mine.id - 1).await.unwrap();
        assert_eq!(before.iter().map(|d| d.id).collect::<Vec<_>>(), vec![mine.id]);
    }
}
