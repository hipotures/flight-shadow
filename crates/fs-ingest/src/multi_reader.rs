//! Streaming reader that concatenates split archive parts (`.tar.aa`, `.tar.ab`, ...)
//! without writing any temporary combined archive to disk.

use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};

/// Sequential reader over multiple files in order.
pub struct MultiFileReader {
    paths: Vec<PathBuf>,
    idx: usize,
    current: Option<BufReader<File>>,
}

impl MultiFileReader {
    pub fn open(paths: Vec<PathBuf>) -> Result<Self> {
        ensure!(!paths.is_empty(), "at least one archive file is required");
        let first = File::open(&paths[0])
            .with_context(|| format!("open archive part {}", paths[0].display()))?;
        Ok(Self {
            paths,
            idx: 0,
            current: Some(BufReader::with_capacity(1024 * 1024, first)),
        })
    }
}

impl Read for MultiFileReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let Some(reader) = self.current.as_mut() else {
                return Ok(0);
            };
            let n = reader.read(buf)?;
            if n > 0 {
                return Ok(n);
            }
            self.idx += 1;
            if self.idx >= self.paths.len() {
                self.current = None;
                return Ok(0);
            }
            let next_file = File::open(&self.paths[self.idx])?;
            self.current = Some(BufReader::with_capacity(1024 * 1024, next_file));
        }
    }
}

/// Compute combined SHA-256 hex digest and total byte size across one or more files.
pub fn sha256_files(paths: &[PathBuf]) -> Result<(String, u64)> {
    let mut hasher = Sha256::new();
    let mut total_bytes = 0u64;
    let mut buf = vec![0u8; 1024 * 1024];

    for p in paths {
        let mut f = File::open(p).with_context(|| format!("open {} for sha256", p.display()))?;
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            total_bytes += n as u64;
        }
    }
    let digest = hasher.finalize();
    let hex = digest.iter().map(|b| format!("{b:02x}")).collect::<String>();
    Ok((hex, total_bytes))
}

/// Validate that a tar entry path is safe (no parent-dir traversal or absolute root)
/// and matches an ADSB.lol readsb trace file (`traces/<shard>/trace_full_*.json`).
pub fn is_valid_trace_entry_path(path: &Path) -> bool {
    let mut components: Vec<&str> = Vec::new();
    for comp in path.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::Normal(s) => {
                let Some(s) = s.to_str() else {
                    return false;
                };
                components.push(s);
            }
            // Reject absolute paths, root dirs, prefixes, and `..` traversal
            _ => return false,
        }
    }
    if components.len() < 3 {
        return false;
    }
    let n = components.len();
    components[n - 3] == "traces"
        && components[n - 1].starts_with("trace_full_")
        && components[n - 1].ends_with(".json")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_safe_trace_paths_and_rejects_traversal() {
        assert!(is_valid_trace_entry_path(Path::new(
            "./traces/59/trace_full_3c66b0.json"
        )));
        assert!(is_valid_trace_entry_path(Path::new(
            "traces/a2/trace_full_~2a3b4c.json"
        )));
        assert!(!is_valid_trace_entry_path(Path::new(
            "./heatmap/00.bin.ttf"
        )));
        assert!(!is_valid_trace_entry_path(Path::new(
            "../traces/59/trace_full_3c66b0.json"
        )));
        assert!(!is_valid_trace_entry_path(Path::new(
            "/traces/59/trace_full_3c66b0.json"
        )));
    }
}
