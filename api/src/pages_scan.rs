use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::Mutex;

use crate::release::{build_ok, pages_build};

const MAX_RELEASES: usize = 200;
const MAX_LIST_BYTES: u64 = 2 << 20;
const MAX_FILES: usize = 50_000;
const MAX_DEPTH: usize = 4;
pub(crate) const RELEASES_DIR: &str = ".releases";
const RESCAN: Duration = Duration::from_secs(60);

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct Release {
    pub(crate) seq: u64,
    pub(crate) build: String,
    pub(crate) published_at: Option<DateTime<Utc>>,
    pub(crate) listed: usize,
    pub(crate) present: usize,
    pub(crate) bytes: u64,
    pub(crate) new_files: usize,
    pub(crate) new_bytes: u64,
    pub(crate) current: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct Pages {
    pub(crate) current: String,
    pub(crate) files: usize,
    pub(crate) bytes: u64,
    pub(crate) releases: Vec<Release>,
    pub(crate) loose_files: usize,
    pub(crate) loose_bytes: u64,
    pub(crate) truncated: bool,
    pub(crate) scanned_at: DateTime<Utc>,
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut HashMap<String, u64>) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    for e in entries.flatten() {
        if out.len() >= MAX_FILES {
            return true;
        }
        let Ok(kind) = e.file_type() else { continue };
        let path = e.path();
        if kind.is_dir() && depth < MAX_DEPTH {
            if walk(root, &path, depth + 1, out) {
                return true;
            }
        } else if kind.is_file() {
            let Ok(rel) = path.strip_prefix(root) else { continue };
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            out.insert(rel.to_string_lossy().into_owned(), size);
        }
    }
    false
}

pub(crate) fn release_name(name: &str) -> Option<(u64, String)> {
    let (seq, build) = name.split_once('-')?;
    let seq = seq.parse().ok().filter(|_| seq.bytes().all(|c| c.is_ascii_digit()))?;
    build_ok(build).then(|| (seq, build.to_owned()))
}

pub(crate) fn release_files(list: &str) -> Vec<String> {
    list.lines()
        .map(|l| l.trim().trim_start_matches("./").to_owned())
        .filter(|f| f.starts_with("assets/") && !f.split('/').any(|seg| seg == ".."))
        .collect()
}

pub(crate) fn scan(dir: &Path) -> Option<Pages> {
    let current = pages_build(dir);
    let assets = dir.join("assets");
    if current.is_empty() && !assets.is_dir() {
        return None;
    }
    let mut files = HashMap::new();
    let truncated = walk(dir, &assets, 0, &mut files);
    let mut found: Vec<(u64, String, PathBuf)> = std::fs::read_dir(dir.join(RELEASES_DIR))
        .map(|r| r.flatten().filter_map(|e| release_name(&e.file_name().to_string_lossy()).map(|(n, b)| (n, b, e.path()))).collect())
        .unwrap_or_default();
    found.sort_by_key(|f| f.0);
    if found.len() > MAX_RELEASES {
        found.drain(..found.len() - MAX_RELEASES);
    }
    let newest_current = found.iter().filter(|f| f.1 == current).map(|f| f.0).max();
    let mut seen: HashSet<String> = HashSet::new();
    let mut releases = Vec::new();
    for (seq, build, path) in found {
        let meta = std::fs::metadata(&path).ok().filter(|m| m.is_file() && m.len() <= MAX_LIST_BYTES);
        let Some(meta) = meta else { continue };
        let Ok(list) = std::fs::read_to_string(&path) else { continue };
        let listed = release_files(&list);
        let (mut present, mut bytes, mut new_files, mut new_bytes) = (0, 0, 0, 0);
        for f in &listed {
            let size = files.get(f.as_str()).copied();
            if let Some(size) = size {
                present += 1;
                bytes += size;
            }
            if seen.insert(f.clone()) {
                new_files += 1;
                new_bytes += size.unwrap_or(0);
            }
        }
        let published_at = meta.modified().ok().map(DateTime::<Utc>::from);
        releases.push(Release { current: Some(seq) == newest_current, seq, build, published_at, listed: listed.len(), present, bytes, new_files, new_bytes });
    }
    releases.reverse();
    let loose: Vec<u64> = files.iter().filter(|(k, _)| !seen.contains(k.as_str())).map(|(_, s)| *s).collect();
    Some(Pages {
        current,
        files: files.len(),
        bytes: files.values().sum(),
        releases,
        loose_files: loose.len(),
        loose_bytes: loose.iter().sum(),
        truncated,
        scanned_at: Utc::now(),
    })
}

pub(crate) struct Scanner {
    dir: Option<PathBuf>,
    last: Mutex<Option<(Instant, Option<Pages>)>>,
}

impl Scanner {
    pub(crate) fn from_env() -> Self {
        let dir = std::env::var("PAGES_DIR").ok().map(|d| d.trim().to_owned()).filter(|d| !d.is_empty()).map(PathBuf::from);
        Scanner { dir, last: Mutex::new(None) }
    }

    pub(crate) fn dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    pub(crate) async fn get(&self) -> Option<Pages> {
        let dir = self.dir.clone()?;
        let mut last = self.last.lock().await;
        if let Some((at, pages)) = last.as_ref() {
            if at.elapsed() < RESCAN {
                return pages.clone();
            }
        }
        let pages = tokio::task::spawn_blocking(move || scan(&dir)).await.ok().flatten();
        *last = Some((Instant::now(), pages.clone()));
        pages
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(dir: &Path, rel: &str, bytes: usize) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![b'x'; bytes]).unwrap();
    }

    #[test]
    fn a_release_file_is_a_number_a_build_and_its_asset_paths() {
        assert_eq!(release_name("12-aa18f3d"), Some((12, "aa18f3d".into())));
        assert_eq!(release_name("0-previous"), Some((0, "previous".into())));
        assert_eq!(release_name("x-aa18f3d"), None);
        assert_eq!(release_name("+1-aa18f3d"), None);
        assert_eq!(release_name("3-"), None);
        assert_eq!(release_files("assets/a.js\n./assets/b.css\n\nindex.html\nassets/../../etc/passwd\n"), vec!["assets/a.js", "assets/b.css"]);
    }

    #[test]
    fn each_release_counts_what_it_still_has_and_what_it_added() {
        let dir = std::env::temp_dir().join(format!("pages-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(scan(&dir), None);
        put(&dir, "assets/old-1.js", 30);
        put(&dir, "assets/shared.css", 50);
        put(&dir, "assets/new-1.js", 100);
        put(&dir, "assets/stray.js", 7);
        put(&dir, "index.html", 10);
        std::fs::write(dir.join("version.json"), r#"{"build":"bbbbbbb"}"#).unwrap();
        let rel = dir.join(RELEASES_DIR);
        std::fs::create_dir_all(&rel).unwrap();
        std::fs::write(rel.join("0-previous"), "assets/old-1.js\nassets/gone.js\n").unwrap();
        std::fs::write(rel.join("1-aaaaaaa"), "assets/old-1.js\nassets/shared.css\n").unwrap();
        std::fs::write(rel.join("2-bbbbbbb"), "assets/shared.css\nassets/new-1.js\n").unwrap();
        std::fs::write(rel.join("3-bbbbbbb"), "assets/shared.css\nassets/new-1.js\n").unwrap();
        std::fs::write(rel.join("notes.txt"), "assets/stray.js\n").unwrap();
        let p = scan(&dir).unwrap();
        assert_eq!((p.current.as_str(), p.files, p.bytes, p.loose_files, p.loose_bytes, p.truncated), ("bbbbbbb", 4, 187, 1, 7, false));
        let rows: Vec<(u64, &str, usize, usize, u64, usize, u64, bool)> =
            p.releases.iter().map(|r| (r.seq, r.build.as_str(), r.listed, r.present, r.bytes, r.new_files, r.new_bytes, r.current)).collect();
        assert_eq!(
            rows,
            vec![
                (3, "bbbbbbb", 2, 2, 150, 0, 0, true),
                (2, "bbbbbbb", 2, 2, 150, 1, 100, false),
                (1, "aaaaaaa", 2, 2, 80, 1, 50, false),
                (0, "previous", 2, 1, 30, 2, 30, false),
            ]
        );
        assert!(p.releases.iter().all(|r| r.published_at.is_some()));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
