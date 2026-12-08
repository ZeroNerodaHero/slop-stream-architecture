use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use uuid::Uuid;

pub(crate) const SHOWN: usize = 20;

#[derive(Clone)]
pub(crate) struct Audit {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl Audit {
    pub(crate) fn new(path: PathBuf) -> Self {
        Audit { path, lock: Arc::new(Mutex::new(())) }
    }

    pub(crate) async fn write(&self, line: &Value) -> std::io::Result<()> {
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
    use serde_json::json;

    fn line(id: Uuid, group: &str) -> String {
        json!({ "at": "2026-12-07T00:00:00Z", "actor": "test", "ip": "10.0.0.1", "action": "group.add", "target_id": id, "target_name": "bob", "group": group, "role": "member" }).to_string()
    }

    #[tokio::test]
    async fn past_lines_read_back_newest_first_for_one_target() {
        let dir = std::env::temp_dir().join(format!("admin-audit-{}", Uuid::from_u128(rand::random())));
        std::fs::create_dir_all(&dir).unwrap();
        let audit = Audit::new(dir.join("actions.jsonl"));
        let bob = Uuid::from_u128(rand::random());
        let amy = Uuid::from_u128(rand::random());
        assert!(audit.for_target(bob).await.is_empty());
        let text = [line(bob, "one"), line(amy, "two"), "not json".into(), line(bob, "three")].join("\n");
        std::fs::write(dir.join("actions.jsonl"), format!("{text}\n")).unwrap();
        let got = audit.for_target(bob).await;
        let groups: Vec<_> = got.iter().map(|v| v["group"].as_str().unwrap().to_string()).collect();
        assert_eq!(groups, ["three", "one"]);
        assert_eq!(got[0]["actor"], "test");
        audit.write(&json!({ "action": "groups_cap.set", "target_id": bob, "from": null, "to": 5 })).await.unwrap();
        let got = audit.for_target(bob).await;
        assert_eq!(got.len(), 3);
        assert_eq!(got[0]["action"], "groups_cap.set");
        assert_eq!(got[0]["to"], 5);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
