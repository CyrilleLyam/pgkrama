use serde::{Deserialize, Serialize};
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::Notify;
use tokio_postgres::tls::{ChannelBinding, TlsStream};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TxStatus {
    Idle,
    InTransaction,
    Failed,
    Unknown,
}

impl TxStatus {
    fn from_byte(b: u8) -> TxStatus {
        match b {
            b'I' => TxStatus::Idle,
            b'T' => TxStatus::InTransaction,
            b'E' => TxStatus::Failed,
            _ => TxStatus::Unknown,
        }
    }
}

#[derive(Debug, Default)]
struct Shared {
    status: AtomicU8,
    error_pending: AtomicBool,
    ready: Notify,
}

#[derive(Debug, Clone, Default)]
pub struct TxStatusHandle(Arc<Shared>);

impl TxStatusHandle {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self) -> TxStatus {
        TxStatus::from_byte(self.0.status.load(Ordering::Acquire))
    }

    fn on_ready_for_query(&self, byte: u8) {
        self.0.status.store(byte, Ordering::Release);
        self.0.error_pending.store(false, Ordering::Release);
        self.0.ready.notify_waiters();
    }

    fn on_error_response(&self) {
        self.0.error_pending.store(true, Ordering::Release);
    }

    pub fn error_pending(&self) -> bool {
        self.0.error_pending.load(Ordering::Acquire)
    }

    pub async fn settled(&self) {
        let wait = async {
            loop {
                let notified = self.0.ready.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if !self.error_pending() {
                    return;
                }
                notified.await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), wait).await;
    }
}

#[derive(Debug, Default)]
pub(crate) struct Framer {
    header: [u8; 5],
    header_len: usize,
    body_remaining: usize,
    tag: u8,
}

impl Framer {
    pub(crate) fn feed(&mut self, mut data: &[u8], status: &TxStatusHandle) {
        while !data.is_empty() {
            if self.body_remaining > 0 {
                if self.tag == b'Z' && self.body_remaining == 1 {
                    status.on_ready_for_query(data[0]);
                }
                let n = self.body_remaining.min(data.len());
                self.body_remaining -= n;
                data = &data[n..];
                continue;
            }
            let need = 5 - self.header_len;
            let n = need.min(data.len());
            self.header[self.header_len..self.header_len + n].copy_from_slice(&data[..n]);
            self.header_len += n;
            data = &data[n..];
            if self.header_len == 5 {
                self.header_len = 0;
                self.tag = self.header[0];
                let len = u32::from_be_bytes([self.header[1], self.header[2], self.header[3], self.header[4]]);
                self.body_remaining = (len as usize).saturating_sub(4);
                if self.tag == b'E' {
                    status.on_error_response();
                }
            }
        }
    }
}

pub struct SniffStream<S> {
    inner: S,
    framer: Option<Framer>,
    status: TxStatusHandle,
}

impl<S> SniffStream<S> {
    pub fn armed(inner: S, status: TxStatusHandle) -> Self {
        SniffStream { inner, framer: Some(Framer::default()), status }
    }

    pub fn passthrough(inner: S, status: TxStatusHandle) -> Self {
        SniffStream { inner, framer: None, status }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for SniffStream<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let poll = Pin::new(&mut this.inner).poll_read(cx, buf);
        if let (Poll::Ready(Ok(())), Some(framer)) = (&poll, this.framer.as_mut()) {
            framer.feed(&buf.filled()[before..], &this.status);
        }
        poll
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for SniffStream<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> TlsStream for SniffStream<S> {
    fn channel_binding(&self) -> ChannelBinding {
        ChannelBinding::none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut m = vec![tag];
        m.extend_from_slice(&((body.len() as u32) + 4).to_be_bytes());
        m.extend_from_slice(body);
        m
    }

    fn stream_of(statuses: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend(message(b'R', &[0, 0, 0, 0]));
        out.extend(message(b'S', b"server_version\x0017.2\x00"));
        for (i, s) in statuses.iter().enumerate() {
            out.extend(message(b'T', &vec![7u8; 40 + i]));
            out.extend(message(b'D', &[b'Z'; 33]));
            out.extend(message(b'C', b"SELECT 1\x00"));
            out.extend(message(b'Z', &[*s]));
        }
        out
    }

    #[test]
    fn tracks_every_ready_for_query_in_one_chunk() {
        let status = TxStatusHandle::new();
        assert_eq!(status.get(), TxStatus::Unknown);
        let mut f = Framer::default();
        f.feed(&stream_of(b"ITE"), &status);
        assert_eq!(status.get(), TxStatus::Failed);
    }

    #[test]
    fn survives_every_chunk_boundary() {
        let bytes = stream_of(b"ITEI");
        for chunk in 1..=bytes.len().min(64) {
            let status = TxStatusHandle::new();
            let mut f = Framer::default();
            for piece in bytes.chunks(chunk) {
                f.feed(piece, &status);
            }
            assert_eq!(status.get(), TxStatus::Idle, "chunk size {chunk}");
        }
    }

    #[test]
    fn status_byte_split_from_its_header() {
        let status = TxStatusHandle::new();
        let mut f = Framer::default();
        let m = message(b'Z', b"T");
        f.feed(&m[..5], &status);
        assert_eq!(status.get(), TxStatus::Unknown, "body not seen yet");
        f.feed(&m[5..], &status);
        assert_eq!(status.get(), TxStatus::InTransaction);
    }

    #[test]
    fn data_that_looks_like_a_tag_is_skipped() {
        let status = TxStatusHandle::new();
        let mut f = Framer::default();
        f.feed(&message(b'D', &[b'Z', 0, 0, 0, 5, b'E', b'Z', 0, 0, 0, 5, b'T']), &status);
        assert_eq!(status.get(), TxStatus::Unknown);
        f.feed(&message(b'Z', b"I"), &status);
        assert_eq!(status.get(), TxStatus::Idle);
    }

    #[tokio::test]
    async fn settled_waits_for_the_ready_for_query_after_an_error() {
        let status = TxStatusHandle::new();
        let mut f = Framer::default();
        f.feed(&message(b'Z', b"T"), &status);
        status.settled().await;

        f.feed(&message(b'E', b"SERROR\0C22012\0Mdivision by zero\0\0"), &status);
        assert!(status.error_pending());
        assert_eq!(status.get(), TxStatus::InTransaction, "stale until the ReadyForQuery is read");

        let waiter = {
            let status = status.clone();
            tokio::spawn(async move {
                status.settled().await;
                status.get()
            })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiter.is_finished(), "must keep waiting while the error is unresolved");

        f.feed(&message(b'Z', b"E"), &status);
        assert_eq!(waiter.await.unwrap(), TxStatus::Failed);
        assert!(!status.error_pending());
    }

    #[tokio::test]
    async fn sniff_stream_reports_status_and_passes_bytes_through() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut server, client) = tokio::io::duplex(64);
        let status = TxStatusHandle::new();
        let mut sniff = SniffStream::armed(client, status.clone());

        let payload = stream_of(b"IT");
        let expected = payload.clone();
        tokio::spawn(async move {
            server.write_all(&payload).await.unwrap();
            server.shutdown().await.unwrap();
        });

        let mut got = Vec::new();
        sniff.read_to_end(&mut got).await.unwrap();
        assert_eq!(got, expected);
        assert_eq!(status.get(), TxStatus::InTransaction);
    }

    #[tokio::test]
    async fn passthrough_ignores_bytes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut server, client) = tokio::io::duplex(64);
        let status = TxStatusHandle::new();
        let mut sniff = SniffStream::passthrough(client, status.clone());
        tokio::spawn(async move {
            server.write_all(&message(b'Z', b"E")).await.unwrap();
            server.shutdown().await.unwrap();
        });
        let mut got = Vec::new();
        sniff.read_to_end(&mut got).await.unwrap();
        assert_eq!(status.get(), TxStatus::Unknown);
    }
}
