use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_BYTES: u64 = 8 * 1024 * 1024;

fn dechunk(mut body: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(body.len());
    loop {
        let eol = body.windows(2).position(|w| w == b"\r\n").ok_or("bad chunked body")?;
        let size_hex = std::str::from_utf8(&body[..eol]).map_err(|_| "bad chunk size")?;
        let size = usize::from_str_radix(size_hex.split(';').next().unwrap_or("").trim(), 16).map_err(|_| "bad chunk size")?;
        body = &body[eol + 2..];
        if size == 0 {
            return Ok(out);
        }
        if body.len() < size {
            return Err("short chunk".into());
        }
        out.extend_from_slice(&body[..size]);
        body = body.get(size + 2..).unwrap_or(&[]);
    }
}

pub(crate) fn parse_full(buf: &[u8]) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
    let split = buf.windows(4).position(|w| w == b"\r\n\r\n").ok_or("no http answer")?;
    let head = std::str::from_utf8(&buf[..split]).map_err(|_| "bad header")?;
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).ok_or("bad status line")?;
    let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned())).collect();
    let chunked = headers.iter().any(|(k, v)| k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked"));
    let raw = &buf[split + 4..];
    Ok((status, headers, if chunked { dechunk(raw)? } else { raw.to_vec() }))
}

pub(crate) trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

pub(crate) async fn connect(addr: &str) -> Result<Box<dyn Io>, String> {
    if let Some(hostport) = addr.strip_prefix("tcp://") {
        let s = tokio::net::TcpStream::connect(hostport.trim_end_matches('/')).await.map_err(|e| format!("{addr}: {e}"))?;
        return Ok(Box::new(s));
    }
    let path = addr.strip_prefix("unix://").unwrap_or(addr);
    let s = tokio::net::UnixStream::connect(path).await.map_err(|e| format!("{addr}: {e}"))?;
    Ok(Box::new(s))
}

pub(crate) async fn hijack(addr: &str, path: &str, body: &[u8], timeout: Duration) -> Result<(Box<dyn Io>, Vec<u8>), String> {
    let talk = async {
        let mut s = connect(addr).await?;
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        s.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        s.write_all(body).await.map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = s.read(&mut chunk).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("closed before the upgrade".to_owned());
            }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..end]).to_string();
                let status: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
                if status != 101 && status != 200 {
                    return Err(format!("answered {status}"));
                }
                let rest = buf[end + 4..].to_vec();
                return Ok((s, rest));
            }
            if buf.len() > 64 * 1024 {
                return Err("header too long".to_owned());
            }
        }
    };
    tokio::time::timeout(timeout, talk).await.map_err(|_| format!("no answer from {addr} in {}s", timeout.as_secs()))?
}

pub(crate) async fn request(socket: &str, method: &str, path: &str, body: Option<&[u8]>, timeout: Duration) -> Result<(u16, Vec<u8>), String> {
    request_with(socket, method, path, body, &[], timeout).await.map(|(status, _, body)| (status, body))
}

pub(crate) async fn request_with(socket: &str, method: &str, path: &str, body: Option<&[u8]>, extra: &[(&str, &str)], timeout: Duration) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
    let talk = async {
        let mut s = connect(socket).await?;
        let mut req = format!("{method} {path} HTTP/1.0\r\nHost: localhost\r\n");
        for (k, v) in extra {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        if let Some(b) = body {
            req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
        }
        req.push_str("\r\n");
        s.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        if let Some(b) = body {
            s.write_all(b).await.map_err(|e| e.to_string())?;
        }
        let mut buf = Vec::new();
        (&mut s).take(MAX_BYTES).read_to_end(&mut buf).await.map_err(|e| e.to_string())?;
        Ok::<_, String>(buf)
    };
    let buf = tokio::time::timeout(timeout, talk).await.map_err(|_| format!("no answer from {socket} in {}s", timeout.as_secs()))??;
    parse_full(&buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_and_chunked() {
        let parse = |b: &[u8]| parse_full(b).map(|(status, _, body)| (status, body));
        assert_eq!(parse(b"HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n{}").unwrap(), (200, b"{}".to_vec()));
        assert_eq!(parse(b"HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n").unwrap(), (404, b"abc".to_vec()));
        assert!(parse(b"garbage").is_err());
        let (_, h, _) = parse_full(b"HTTP/1.1 200 OK\r\nEtag: \"/config/apps/http/servers 1a2b\"\r\nContent-Length: 2\r\n\r\n{}").unwrap();
        assert!(h.contains(&("etag".to_owned(), "\"/config/apps/http/servers 1a2b\"".to_owned())));
    }
}
