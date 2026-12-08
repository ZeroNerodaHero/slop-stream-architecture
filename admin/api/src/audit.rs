use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use uuid::Uuid;

pub(crate) const SHOWN: usize = 20;

#[derive(Clone)]
pub(crate) struct Audit {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}

pub(crate) struct Action<'a> {
    pub(crate) actor: &'a str,
    pub(crate) ip: &'a str,
    pub(crate) action: &'a str,
    pub(crate) target_id: Uuid,
    pub(crate) target_name: &'a str,
    pub(crate) group: &'a str,
    pub(crate) role: &'a str,
}

impl Action<'_> {
    pub(crate) fn line(&self) -> Value {
        json!({
            "at": Utc::now().to_rfc3339(),
            "actor": self.actor,
            "ip": self.ip,
            "action": self.action,
            "target_id": self.target_id,
            "target_name": self.target_name,
            "group": self.group,
            "role": self.role,
        })
    }
}

impl Audit {
    pub(crate) fn new(path: PathBuf) -> Self {
        Audit { path, lock: Arc::new(Mutex::new(())) }
    }

    pub(crate) async fn write(&self, action: &Action<'_>) -> std::io::Result<()> {
        let line = action.line();
        let _held = self.lock.lock().await;
        let mut f = tokio::fs::OpenOptions::new().create(true).append(true).open(&self.path).await?;
        f.write_all(format!("{line}\n").as_bytes()).await?;
        f.sync_data().await?;
        log::info!("audit: {line}");
        Ok(())
    }

    pub(crate) async fn for_target(&self, id: Uuid) -> Vec<Value> {
        let text = match tokio::fs::read_to_string(&self.path).await {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
            Err(e) => {
                log::warn!("audit: read {}: {e}", self.path.display());
                return Vec::new();
            }
        };
        let id = id.to_string();
        text
            .lines()
            .rev()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|v| v.get("target_id").and_then(Value::as_str) == Some(id.as_str()))
            .take(SHOWN)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn act(id: Uuid, group: &str) -> Action<'_> {
        Action { actor: "test", ip: "10.0.0.1", action: "group.add", target_id: id, target_name: "bob", group, role: "member" }
    }

    #[tokio::test]
    async fn lines_append_and_read_back_newest_first_for_one_target() {
        let dir = std::env::temp_dir().join(format!("admin-audit-{}", Uuid::from_u128(rand::random())));
        std::fs::create_dir_all(&dir).unwrap();
        let audit = Audit::new(dir.join("actions.jsonl"));
        let bob = Uuid::from_u128(rand::random());
        let amy = Uuid::from_u128(rand::random());
        assert!(audit.for_target(bob).await.is_empty());
        audit.write(&act(bob, "one")).await.unwrap();
        audit.write(&act(amy, "two")).await.unwrap();
        audit.write(&act(bob, "three")).await.unwrap();
        let got = audit.for_target(bob).await;
        let groups: Vec<_> = got.iter().map(|v| v["group"].as_str().unwrap().to_string()).collect();
        assert_eq!(groups, ["three", "one"]);
        assert_eq!(got[0]["actor"], "test");
        assert_eq!(std::fs::read_to_string(dir.join("actions.jsonl")).unwrap().lines().count(), 3);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
