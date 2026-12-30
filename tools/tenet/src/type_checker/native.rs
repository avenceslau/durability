//! tsrs type checking is recursive and synchronous. A dedicated stack keeps it
//! off Rayon and editor threads and lets the caller enforce a response timeout.

use super::client::Backend;
use super::protocol::{
    InitializeResult, Location, Position, Range, ServerCapabilities, TextDocumentSyncOptions,
};
use super::tsrs::MAXIMUM_HOVER_LENGTH;
use super::TypeCheckerError;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tsrs_core::context::Context;
use tsrs_lsproto as proto;
use tsrs_project::{Session, SessionInit, SessionOptions};
use tsrs_vfs::{bundled, osvfs};

// Match the stack reserved by tsrs_lsp for its own request workers.
// Deep generic expansions can overflow a normal Rust thread stack.
const WORKER_STACK_SIZE: usize = 512 << 20;

#[derive(Default)]
pub(super) struct Native {
    jobs: Option<mpsc::SyncSender<Job>>,
}

enum Job {
    Open(proto::DocumentUri, String),
    Change(proto::DocumentUri, i32, String),
    Close(proto::DocumentUri),
    Hover {
        params: proto::HoverParams,
        ctx: Context,
        reply: mpsc::Sender<Result<Option<String>, TypeCheckerError>>,
    },
    Definition {
        uri: proto::DocumentUri,
        position: proto::Position,
        ctx: Context,
        reply: mpsc::Sender<Result<Vec<Location>, TypeCheckerError>>,
    },
    Shutdown(mpsc::Sender<()>),
}

struct NoInstall;

impl tsrs_project::NpmExecutor for NoInstall {
    fn npm_install(&self, _: &str, _: &[String]) -> Result<Vec<u8>, String> {
        Err("automatic type acquisition is disabled in tenet".into())
    }
}

fn session(ctx: &Context, root: proto::DocumentUri) -> Arc<Session> {
    let session = tsrs_project::new_session(&SessionInit {
        background_ctx: ctx.clone(),
        options: Arc::new(SessionOptions {
            current_directory: root.file_name(),
            default_library_path: bundled::default_lib_path(),
            position_encoding: proto::PositionEncodingKind::UTF16,
            ..Default::default()
        }),
        fs: Arc::new(bundled::wrap_fs(osvfs::fs())),
        client: None,
        logger: None,
        npm_executor: Some(Arc::new(NoInstall)),
        parse_cache: None,
        content_mapped_parse_cache: None,
    });
    let mut preferences = tsrs_ls::lsutil::new_default_user_preferences();
    preferences.maximum_hover_length = MAXIMUM_HOVER_LENGTH;
    session.initialize_with_user_config(preferences);
    session
}

fn hover(
    session: &Session,
    ctx: &Context,
    params: &proto::HoverParams,
) -> Result<Option<String>, TypeCheckerError> {
    let result = session
        .get_language_service(ctx, &params.text_document.uri)
        .and_then(|service| service.provide_hover(ctx, params))
        .map_err(|err| TypeCheckerError::LspError(err.to_string()))?;
    Ok(result
        .hover
        .and_then(|hover| hover.contents.markup_content)
        .map(|content| content.value.trim().to_owned())
        .filter(|text| !text.is_empty()))
}

fn definition(
    session: &Session,
    ctx: &Context,
    uri: &proto::DocumentUri,
    position: proto::Position,
) -> Result<Vec<Location>, TypeCheckerError> {
    let found = session
        .get_language_service(ctx, uri)
        .and_then(|service| service.provide_definition(ctx, uri, position))
        .map_err(|err| TypeCheckerError::LspError(err.to_string()))?;
    let point = |position: proto::Position| Position {
        line: position.line,
        character: position.character,
    };
    Ok(found
        .location
        .into_iter()
        .chain(found.locations.into_iter().flatten())
        .map(|location| Location {
            uri: location.uri.as_str().to_owned(),
            range: Range {
                start: point(location.range.start),
                end: point(location.range.end),
            },
        })
        .collect())
}

fn run(root: proto::DocumentUri, ready: mpsc::Sender<mpsc::SyncSender<Job>>) {
    let ctx = Context::background();
    let session = session(&ctx, root);
    // Bound queued document contents if a project stalls. The client must
    // still be able to time out and shut down when the worker is busy.
    let (tx, rx) = mpsc::sync_channel(64);
    let mut stopped = None;
    if ready.send(tx).is_ok() {
        for job in rx {
            match job {
                Job::Open(uri, text) => {
                    session.did_open_file(&ctx, uri, 1, text, proto::LanguageKind::TypeScript)
                }
                Job::Change(uri, version, text) => session.did_change_file(
                    &ctx,
                    uri,
                    version,
                    vec![proto::TextDocumentContentChangePartialOrWholeDocument {
                        whole_document: Some(proto::TextDocumentContentChangeWholeDocument {
                            text,
                        }),
                        partial: None,
                    }],
                ),
                Job::Close(uri) => session.did_close_file(&ctx, uri),
                Job::Hover { params, ctx, reply } => {
                    if !ctx.is_canceled() {
                        let _ = reply.send(hover(&session, &ctx, &params));
                    }
                }
                Job::Definition {
                    uri,
                    position,
                    ctx,
                    reply,
                } => {
                    if !ctx.is_canceled() {
                        let _ = reply.send(definition(&session, &ctx, &uri, position));
                    }
                }
                Job::Shutdown(reply) => {
                    stopped = Some(reply);
                    break;
                }
            }
        }
    }
    session.close();
    if let Some(reply) = stopped {
        let _ = reply.send(());
    }
}

fn document(uri: &str) -> Result<proto::DocumentUri, TypeCheckerError> {
    let uri = proto::DocumentUri::from(uri);
    uri.check().map_err(TypeCheckerError::LspError)?;
    Ok(uri)
}

fn disconnected() -> TypeCheckerError {
    TypeCheckerError::LspError("tsrs worker disconnected".into())
}

fn receive<T>(rx: mpsc::Receiver<T>, timeout: Duration) -> Result<T, TypeCheckerError> {
    rx.recv_timeout(timeout).map_err(|error| match error {
        mpsc::RecvTimeoutError::Timeout => TypeCheckerError::Timeout(timeout),
        mpsc::RecvTimeoutError::Disconnected => disconnected(),
    })
}

impl Native {
    fn send(&mut self, job: Job) -> Result<(), TypeCheckerError> {
        let jobs = self.jobs.as_ref().ok_or(TypeCheckerError::NotInitialized)?;
        match jobs.try_send(job) {
            Ok(()) => Ok(()),
            Err(mpsc::TrySendError::Disconnected(_)) => Err(disconnected()),
            Err(mpsc::TrySendError::Full(job)) => {
                // A missed edit leaves the session behind the editor. Never
                // serve hovers from that snapshot after the queue drains.
                if !matches!(job, Job::Hover { .. } | Job::Definition { .. }) {
                    self.jobs = None;
                }
                Err(TypeCheckerError::LspError(
                    "tsrs worker queue is full".into(),
                ))
            }
        }
    }
}

impl Backend for Native {
    fn initialize(
        &mut self,
        root_uri: &str,
        timeout: Duration,
    ) -> Result<InitializeResult, TypeCheckerError> {
        let root = document(root_uri)?;
        let (ready, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("tenet-tsrs".into())
            .stack_size(WORKER_STACK_SIZE)
            .spawn(move || run(root, ready))?;
        self.jobs = Some(receive(rx, timeout)?);
        Ok(InitializeResult {
            capabilities: ServerCapabilities {
                hover_provider: Some(true),
                text_document_sync: Some(TextDocumentSyncOptions {
                    open_close: Some(true),
                    change: Some(1),
                }),
            },
        })
    }

    fn open(&mut self, uri: &str, text: String) -> Result<(), TypeCheckerError> {
        self.send(Job::Open(document(uri)?, text))
    }

    fn change(&mut self, uri: &str, version: i32, text: String) -> Result<(), TypeCheckerError> {
        self.send(Job::Change(document(uri)?, version, text))
    }

    fn close(&mut self, uri: &str) -> Result<(), TypeCheckerError> {
        self.send(Job::Close(document(uri)?))
    }

    fn hover(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
        timeout: Duration,
    ) -> Result<Option<String>, TypeCheckerError> {
        let params = proto::HoverParams {
            text_document: proto::TextDocumentIdentifier {
                uri: document(uri)?,
            },
            position: proto::Position { line, character },
            ..Default::default()
        };
        // A timed-out request may finish after the next query is queued. Giving
        // each hover its own reply channel prevents stale responses crossing over.
        let (reply, rx) = mpsc::channel();
        let (ctx, cancel) = Context::background().with_cancel();
        self.send(Job::Hover { params, ctx, reply })?;
        let result = receive(rx, timeout);
        cancel.call();
        result?
    }

    fn definition(
        &mut self,
        uri: &str,
        line: u32,
        character: u32,
        timeout: Duration,
    ) -> Result<Vec<Location>, TypeCheckerError> {
        let uri = document(uri)?;
        let position = proto::Position { line, character };
        let (reply, rx) = mpsc::channel();
        let (ctx, cancel) = Context::background().with_cancel();
        self.send(Job::Definition {
            uri,
            position,
            ctx,
            reply,
        })?;
        let result = receive(rx, timeout);
        cancel.call();
        result?
    }

    fn shutdown(&mut self) {
        if let Some(jobs) = self.jobs.take() {
            let (tx, rx) = mpsc::channel();
            if jobs.try_send(Job::Shutdown(tx)).is_ok() {
                let _ = rx.recv_timeout(Duration::from_millis(100));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overloaded_worker_cannot_serve_hovers_after_a_missed_edit() {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut native = Native { jobs: Some(tx) };
        let uri = "file:///tmp/test/overload.ts";
        native.open(uri, "let a = 1".into()).unwrap();
        assert!(native.change(uri, 2, "let a = true".into()).is_err());
        assert!(matches!(rx.recv().unwrap(), Job::Open(..)));
        assert!(matches!(
            native.hover(uri, 0, 4, Duration::ZERO),
            Err(TypeCheckerError::NotInitialized)
        ));
    }

    #[test]
    fn timed_out_hover_cannot_deliver_a_stale_reply() {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut native = Native { jobs: Some(tx) };
        let uri = "file:///tmp/test/timeout.ts";
        let result = native.hover(uri, 0, 0, Duration::ZERO);
        assert!(matches!(result, Err(TypeCheckerError::Timeout(_))));
        let Job::Hover { ctx, reply, .. } = rx.recv().unwrap() else {
            panic!("expected hover");
        };
        assert!(ctx.is_canceled());
        assert!(reply.send(Ok(Some("stale".into()))).is_err());
    }
}
