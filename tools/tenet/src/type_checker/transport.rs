//! Only an explicit binary or an unbundled build needs JSON-RPC.
//! Keep subprocess I/O and server-initiated requests off the native path.

use super::client::Backend;
use super::protocol::*;
use super::TypeCheckerError;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use tracing::debug;

enum ReaderMessage {
    /// A JSON message was read successfully.
    Message(serde_json::Value),
    /// An error occurred while reading.
    Error(String),
}

pub(super) struct External {
    child: Child,
    writer: BufWriter<ChildStdin>,
    message_rx: mpsc::Receiver<ReaderMessage>,
    request_id: u32,
}

impl External {
    pub(super) fn spawn(binary: &Path) -> Result<Self, TypeCheckerError> {
        debug!(binary = %binary.display(), "Starting external tsrs");
        let mut child = Command::new(binary)
            .args(["--lsp", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                TypeCheckerError::BinaryNotFound(format!(
                    "Failed to start tsrs at {}: {e}",
                    binary.display()
                ))
            })?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(TypeCheckerError::LspError(
                "Failed to capture tsrs stdio".into(),
            ));
        };
        let (tx, message_rx) = mpsc::channel();
        thread::spawn(move || Self::reader_loop(&mut BufReader::new(stdout), tx));
        Ok(Self {
            child,
            writer: BufWriter::new(stdin),
            message_rx,
            request_id: 0,
        })
    }

    fn reader_loop(reader: &mut impl BufRead, tx: mpsc::Sender<ReaderMessage>) {
        loop {
            match Self::read_single_message(reader) {
                Ok(msg) => {
                    if tx.send(ReaderMessage::Message(msg)).is_err() {
                        // Receiver dropped, exit the loop
                        break;
                    }
                }
                Err(e) => {
                    // Send error and exit - the process is likely dead or pipe closed
                    let _ = tx.send(ReaderMessage::Error(e.to_string()));
                    break;
                }
            }
        }
    }

    /// Read a single LSP message from the reader.
    fn read_single_message(
        reader: &mut impl BufRead,
    ) -> Result<serde_json::Value, TypeCheckerError> {
        let mut content_length: Option<usize> = None;
        let mut header_line = String::new();

        loop {
            header_line.clear();
            reader.read_line(&mut header_line)?;
            let line = header_line.trim();

            if line.is_empty() {
                break;
            }

            if let Some(len_str) = line.strip_prefix("Content-Length: ") {
                content_length = len_str.parse().ok();
            }
        }

        let content_length = content_length.ok_or_else(|| {
            TypeCheckerError::LspError("Missing Content-Length header".to_string())
        })?;

        let mut body = vec![0u8; content_length];
        reader.read_exact(&mut body)?;

        let raw: serde_json::Value = serde_json::from_slice(&body)?;
        Ok(raw)
    }

    fn extract_type_from_hover_contents(contents: HoverContents) -> Option<String> {
        match contents {
            HoverContents::Single(content) => Self::extract_from_marked_string(content),
            HoverContents::Array(arr) => {
                // Try to find the most useful content (prefer typescript code blocks)
                for item in arr {
                    if let Some(s) = Self::extract_from_marked_string(item) {
                        return Some(s);
                    }
                }
                None
            }
        }
    }

    fn extract_from_marked_string(content: MarkedStringOrMarkup) -> Option<String> {
        match content {
            MarkedStringOrMarkup::String(s) => {
                if s.is_empty() {
                    None
                } else {
                    Some(s)
                }
            }
            MarkedStringOrMarkup::MarkupContent(mc) => {
                if mc.value.is_empty() {
                    None
                } else {
                    // Strip markdown code block markers if present
                    let value = mc.value.trim();
                    if value.starts_with("```") {
                        // Find the end of the first line and the closing ```
                        let lines: Vec<&str> = value.lines().collect();
                        if lines.len() >= 2 {
                            let content_lines: Vec<&str> = lines[1..lines.len() - 1].to_vec();
                            Some(content_lines.join("\n"))
                        } else {
                            Some(value.to_string())
                        }
                    } else {
                        Some(value.to_string())
                    }
                }
            }
            MarkedStringOrMarkup::MarkedString(ms) => {
                if ms.value.is_empty() {
                    None
                } else {
                    Some(ms.value)
                }
            }
        }
    }

    fn request<P: serde::Serialize, R: serde::de::DeserializeOwned>(
        &mut self,
        method: &'static str,
        params: P,
        timeout: Duration,
    ) -> Result<Option<R>, TypeCheckerError> {
        self.request_id = self.request_id.wrapping_add(1);
        let id = self.request_id;
        self.send(&JsonRpcRequest::new(id, method, params))?;
        let response = Self::read_response(&self.message_rx, &mut self.writer, id, timeout)?;
        if let Some(error) = response.error {
            return Err(TypeCheckerError::JsonRpcError {
                code: error.code,
                message: error.message,
            });
        }
        Ok(response.result)
    }

    fn send(&mut self, message: &impl serde::Serialize) -> Result<(), TypeCheckerError> {
        let body = serde_json::to_vec(message)?;
        write!(self.writer, "Content-Length: {}\r\n\r\n", body.len())?;
        self.writer.write_all(&body)?;
        self.writer.flush()?;
        Ok(())
    }

    fn read_response<R: serde::de::DeserializeOwned>(
        message_rx: &mpsc::Receiver<ReaderMessage>,
        writer: &mut impl Write,
        expected_id: u32,
        timeout: Duration,
    ) -> Result<JsonRpcResponse<R>, TypeCheckerError> {
        let start = std::time::Instant::now();

        loop {
            // Calculate remaining time
            let elapsed = start.elapsed();
            if elapsed >= timeout {
                return Err(TypeCheckerError::Timeout(timeout));
            }
            let remaining = timeout - elapsed;

            // Wait for a message with timeout
            match message_rx.recv_timeout(remaining) {
                Ok(ReaderMessage::Message(raw)) => {
                    // Check message type:
                    // - Response: has "id" but no "method"
                    // - Request (server->client): has "id" AND "method"
                    // - Notification: has "method" but no "id"
                    // - Error notification: has "error" but no "id"
                    let has_id = raw.get("id").is_some();
                    let has_method = raw.get("method").is_some();

                    if has_id && !has_method {
                        // A request that timed out can still be answered later; accepting that
                        // late reply would shift every subsequent response by one request.
                        if raw["id"].as_u64() != Some(u64::from(expected_id)) {
                            debug!(
                                expected_id,
                                response_id = %raw["id"],
                                "Discarding response to an earlier request"
                            );
                            continue;
                        }
                        let response: JsonRpcResponse<R> = serde_json::from_value(raw)?;
                        return Ok(response);
                    }

                    if has_id && has_method {
                        // Server-initiated request - we need to respond to unblock the server
                        // Send a null result response to acknowledge the request
                        if let Some(id) = raw.get("id") {
                            let response_body = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": null
                            });
                            let body = serde_json::to_vec(&response_body)?;
                            write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
                            writer.write_all(&body)?;
                            writer.flush()?;
                        }
                        // Continue reading for our actual response
                        continue;
                    }

                    // Notification - skip it and continue reading
                }
                Ok(ReaderMessage::Error(e)) => {
                    return Err(TypeCheckerError::LspError(e));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(TypeCheckerError::Timeout(timeout));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(TypeCheckerError::LspError(
                        "Reader thread disconnected".to_string(),
                    ));
                }
            }
        }
    }
}

impl Backend for External {
    fn initialize(
        &mut self,
        root_uri: &str,
        timeout: Duration,
    ) -> Result<InitializeResult, TypeCheckerError> {
        let params = InitializeParams {
            process_id: Some(std::process::id()),
            root_uri: Some(root_uri.to_string()),
            capabilities: ClientCapabilities {
                text_document: TextDocumentClientCapabilities {
                    hover: HoverClientCapabilities {
                        content_format: vec!["plaintext".to_string()],
                    },
                },
            },
            initialization_options: Some(super::tsrs::initialization_options()),
        };

        let result = self
            .request("initialize", params, timeout)?
            .ok_or_else(|| TypeCheckerError::LspError("Empty initialize response".into()))?;
        self.send(&JsonRpcNotification::new(
            "initialized",
            serde_json::json!({}),
        ))?;
        Ok(result)
    }

    fn open(&mut self, uri: &str, text: String) -> Result<(), TypeCheckerError> {
        self.send(&JsonRpcNotification::new(
            "textDocument/didOpen",
            DidOpenTextDocumentParams {
                text_document: TextDocumentItem {
                    uri: uri.into(),
                    language_id: "typescript".into(),
                    version: 1,
                    text,
                },
            },
        ))
    }

    fn change(&mut self, uri: &str, version: i32, text: String) -> Result<(), TypeCheckerError> {
        self.send(&JsonRpcNotification::new(
            "textDocument/didChange",
            DidChangeTextDocumentParams {
                text_document: VersionedTextDocumentIdentifier {
                    uri: uri.into(),
                    version,
                },
                content_changes: vec![TextDocumentContentChangeEvent { range: None, text }],
            },
        ))
    }

    fn close(&mut self, uri: &str) -> Result<(), TypeCheckerError> {
        self.send(&JsonRpcNotification::new(
            "textDocument/didClose",
            DidCloseTextDocumentParams {
                text_document: TextDocumentIdentifier { uri: uri.into() },
            },
        ))
    }

    fn hover(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
        timeout: Duration,
    ) -> Result<Option<String>, TypeCheckerError> {
        let params = TextDocumentPositionParams {
            text_document: TextDocumentIdentifier { uri: uri.into() },
            position: Position { line, character },
        };
        let result: Option<Hover> = self.request("textDocument/hover", params, timeout)?;
        Ok(result.and_then(|hover| Self::extract_type_from_hover_contents(hover.contents)))
    }

    fn definition(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
        timeout: Duration,
    ) -> Result<Vec<Location>, TypeCheckerError> {
        let params = TextDocumentPositionParams {
            text_document: TextDocumentIdentifier { uri: uri.into() },
            position: Position { line, character },
        };
        let result = self.request("textDocument/definition", params, timeout)?;
        Ok(match result {
            None => Vec::new(),
            Some(Definition::Single(location)) => vec![location],
            Some(Definition::Multiple(locations)) => locations,
        })
    }

    fn shutdown(&mut self) {
        let _ = self.request::<_, serde_json::Value>(
            "shutdown",
            ShutdownParams {},
            Duration::from_millis(100),
        );
        let _ = self.send(&JsonRpcNotification::new("exit", serde_json::Value::Null));
    }
}

impl Drop for External {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(id: u32, result: &str) -> ReaderMessage {
        ReaderMessage::Message(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result }))
    }

    #[test]
    fn read_response_skips_stale_reply() {
        let (tx, rx) = mpsc::channel();
        tx.send(response(2, "stale")).unwrap();
        tx.send(response(3, "fresh")).unwrap();

        let resp: JsonRpcResponse<String> =
            External::read_response(&rx, &mut Vec::new(), 3, Duration::from_secs(1)).unwrap();

        assert_eq!(resp.result.as_deref(), Some("fresh"));
    }

    #[test]
    fn read_response_times_out_on_only_stale_replies() {
        let (tx, rx) = mpsc::channel();
        tx.send(response(2, "stale")).unwrap();

        let result: Result<JsonRpcResponse<String>, _> =
            External::read_response(&rx, &mut Vec::new(), 3, Duration::from_millis(50));

        assert!(matches!(result, Err(TypeCheckerError::Timeout(_))));
        drop(tx);
    }
}
