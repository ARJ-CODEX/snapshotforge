// SnapshotForge parallel SHA-256 hasher. Owner: A.R.J.
// Protocol: NUL-separated absolute file paths on stdin; one JSON object
// per line on stdout: {"path": "...", "hash": "<sha256 hex>"} or
// {"path": "...", "error": "..."}. Symlinks are refused, never followed.
// No shell, no network, no writes.
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;

fn hash_file(path: &str) -> Result<String, String> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() {
        return Err("symlink refused".into());
    }
    if !meta.is_file() {
        return Err("not a regular file".into());
    }
    // O_NONBLOCK: a path swapped for a FIFO after the metadata check
    // must error, not hang the helper (and its idle-timeout fallback).
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(0o4000) // O_NONBLOCK on Linux
            .open(path)
            .map_err(|e| e.to_string())?
    };
    #[cfg(not(unix))]
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 262_144];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 1 && args[1] == "--version" {
        println!("snapshotforge-hash 1.0.0");
        return ExitCode::SUCCESS;
    }
    let mut input = Vec::new();
    // Bounded stdin: 2,000,000 paths of at most 4096 bytes, plus slack.
    if io::stdin().take(9_000_000_000).read_to_end(&mut input).is_err()
        || input.len() >= 9_000_000_000
    {
        return ExitCode::FAILURE;
    }
    let paths: Vec<String> = input
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    if paths.len() > 2_000_000 {
        eprintln!("too many paths");
        return ExitCode::FAILURE;
    }
    let workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, 8);
    let next = AtomicUsize::new(0);
    let completed = AtomicUsize::new(0);
    // Stream each result as its file finishes and heartbeat while a
    // single huge file hashes: the caller idle-kills only a silent
    // (frozen) helper, never a long healthy hash, and progress in
    // the UI stays live instead of freezing until the whole batch.
    let (tx, rx) = mpsc::channel::<String>();
    let writer = std::thread::spawn(move || {
        let stdout = io::stdout();
        let mut lock = stdout.lock();
        while let Ok(line) = rx.recv() {
            if writeln!(lock, "{line}").is_err() || lock.flush().is_err() {
                return false;
            }
        }
        true
    });
    let heartbeat_tx = tx.clone();
    std::thread::scope(|scope| {
        let hb_completed = &completed;
        let hb_paths = &paths;
        scope.spawn(move || {
            let mut waited_ms = 0u64;
            while hb_completed.load(Ordering::Relaxed) < hb_paths.len() {
                std::thread::sleep(std::time::Duration::from_millis(250));
                waited_ms += 250;
                if waited_ms >= 5000
                    && hb_completed.load(Ordering::Relaxed) < hb_paths.len()
                {
                    waited_ms = 0;
                    if heartbeat_tx
                        .send("{\"heartbeat\":true}".to_string())
                        .is_err()
                    {
                        break;
                    }
                }
            }
        });
        for _ in 0..workers.min(paths.len().max(1)) {
            let tx = tx.clone();
            let next = &next;
            let completed = &completed;
            let paths = &paths;
            scope.spawn(move || loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= paths.len() {
                    break;
                }
                let line = match hash_file(&paths[i]) {
                    Ok(hash) => format!(
                        "{{\"path\":\"{}\",\"hash\":\"{}\"}}",
                        json_escape(&paths[i]),
                        hash
                    ),
                    Err(e) => format!(
                        "{{\"path\":\"{}\",\"error\":\"{}\"}}",
                        json_escape(&paths[i]),
                        json_escape(&e)
                    ),
                };
                let sent = tx.send(line).is_ok();
                completed.fetch_add(1, Ordering::Relaxed);
                if !sent {
                    break;
                }
            });
        }
    });
    drop(tx);
    match writer.join() {
        Ok(true) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}
