//! Process-local *downstream winner bodies*, not upstream sockets or account concurrency.
//! No identity is accepted from request headers, wire events or executor JSON.
use axum::{
    body::{Body, Bytes},
    response::Response,
};
use hyper::body::{Body as HttpBody, Frame, SizeHint};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    task::{Context, Poll},
};
pub(crate) const CHAT_SCOPE: &str = "openai_chat_completions_native_winner_body";
#[derive(Clone, Hash, Eq, PartialEq)]
struct Account(String, String, u64);
#[derive(Default, Clone)]
enum Observation {
    #[default]
    None,
    One(Account),
    Ambiguous,
}
#[derive(Default, Clone)]
pub struct Receipt(Arc<Mutex<Observation>>);
tokio::task_local! { static RECEIPT: Receipt; }
impl Receipt {
    pub(crate) async fn scope<F: Future>(&self, fut: F) -> F::Output {
        RECEIPT.scope(self.clone(), fut).await
    }
    fn observe(&self, key: Account) {
        let mut v = self.0.lock().unwrap_or_else(|e| e.into_inner());
        match &*v {
            Observation::None => *v = Observation::One(key),
            Observation::One(prior) if prior != &key => *v = Observation::Ambiguous,
            _ => {}
        }
    }
}
// Invoked only after the native transport has passed durable admission.
pub(crate) fn admitted(tenant: &str, account: &str, generation: u64) {
    let _ =
        RECEIPT.try_with(|r| r.observe(Account(tenant.to_owned(), account.to_owned(), generation)));
}
type Key = (&'static str, Account);
#[derive(Default)]
struct Counts {
    entries: HashMap<Key, usize>,
    unknown: usize,
}
fn counts() -> &'static Mutex<Counts> {
    static COUNTS: OnceLock<Mutex<Counts>> = OnceLock::new();
    COUNTS.get_or_init(Default::default)
}
struct Guard(Option<Key>);
impl Guard {
    fn enter(receipt: Receipt, scope: &'static str) -> Option<Self> {
        let key = match receipt.0.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            Observation::One(a) => Some((scope, a)),
            Observation::None => return None,
            Observation::Ambiguous => None,
        };
        let mut c = counts().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(k) = key {
            if c.entries.len() < 4096 || c.entries.contains_key(&k) {
                *c.entries.entry(k.clone()).or_default() += 1;
                return Some(Self(Some(k)));
            }
        }
        c.unknown += 1;
        Some(Self(None))
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        let mut c = counts().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(k) = &self.0 {
            if let Some(n) = c.entries.get_mut(k) {
                *n -= 1;
                if *n == 0 {
                    c.entries.remove(k);
                }
            }
        } else {
            c.unknown -= 1;
        }
    }
}
pub(crate) fn count(
    tenant: &str,
    account: &str,
    generation: u64,
    scope: &'static str,
) -> Option<usize> {
    let c = counts().lock().unwrap_or_else(|e| e.into_inner());
    (c.unknown == 0).then(|| {
        c.entries
            .get(&(scope, Account(tenant.into(), account.into(), generation)))
            .copied()
            .unwrap_or(0)
    })
}
struct WinnerBody {
    inner: Body,
    guard: Option<Guard>,
}
impl HttpBody for WinnerBody {
    type Data = Bytes;
    type Error = axum::Error;
    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }
    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        let this = self.get_mut();
        let frame = Pin::new(&mut this.inner).poll_frame(cx);
        if matches!(&frame, Poll::Ready(None) | Poll::Ready(Some(Err(_))))
            || this.inner.is_end_stream()
        {
            this.guard.take();
        }
        frame
    }
}
pub(crate) fn hold_response(
    response: Response,
    receipt: Option<Receipt>,
    scope: &'static str,
) -> Response {
    if response.body().is_end_stream() {
        return response;
    }
    let Some(guard) = receipt.and_then(|r| Guard::enter(r, scope)) else {
        return response;
    };
    response.map(|inner| {
        Body::new(WinnerBody {
            inner,
            guard: Some(guard),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;
    #[tokio::test]
    async fn winner_only_same_generation_until_body_eof_or_drop() {
        const S: &str = "test:bodywinner";
        let a = Receipt::default();
        let b = Receipt::default();
        a.scope(async { admitted("t", "loser", 3) }).await;
        b.scope(async {
            admitted("t", "winner", 7);
            admitted("t", "winner", 7);
        })
        .await;
        let response = hold_response("payload".into_response(), Some(b.clone()), S);
        assert_eq!(count("t", "loser", 3, S), Some(0));
        assert_eq!(count("t", "winner", 7, S), Some(1));
        assert_eq!(count("t", "winner", 6, S), Some(0));
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 64)
                .await
                .unwrap(),
            "payload"
        );
        assert_eq!(count("t", "winner", 7, S), Some(0));
        let response = hold_response("pending".into_response(), Some(b), S);
        drop(response);
        assert_eq!(count("t", "winner", 7, S), Some(0));
        assert!(Guard::enter(Receipt::default(), S).is_none());
    }
}
