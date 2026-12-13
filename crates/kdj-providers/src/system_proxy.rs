//! 系统代理：照用，但它连不上时直连。
//!
//! 桌面 App 跟着系统代理走（Windows 的「使用代理服务器」、macOS 的网络代理、环境变量；
//! 从图形界面启动的进程拿不到 shell 里的代理变量）。代理软件（Clash 之类）退出或崩掉后，
//! 系统设置里的代理常常还开着，指向一个已经没人听的端口。这时 KDJ 的每个请求都以
//! `tunnel error … 由于目标计算机积极拒绝，无法连接 (os error 10061)` 失败：网易云、B 站、
//! 检查更新、上报错误全都不通，而浏览器（各有各的代理设置）看着一切正常。2026-12-08
//! 一位 Windows 用户就是这样。
//!
//! reqwest 自己读系统代理只在建 client 的那一刻读一次，之后 client 活多久就冻结多久。
//! 经过 [`system`] 的 client 改成每次建连前看一眼：系统代理现在指向哪里、连不连得上。
//! - 设置和探测结论是一份快照，一起读、一起用 [`TTL`]。过期后重新读、重新探，这次连接
//!   等它探完；只有上一份里有连不上的代理时，这次照旧直连、后台再探——探一个没人听的
//!   端口要等满超时，而活着的代理一毫秒左右就回话。
//! - 代理的端口连不上就直连，连得上照常走代理。代理软件退出或重新打开后，最多 [`TTL`]
//!   加一次探测就跟上。
//!
//! 只认「代理的端口连不上」。代理连得上、但它自己的线路不通（节点挂了，CONNECT 回
//! 502）不在这里处理：那是代理软件的规则，绕开它可能正违背用户的意思。
//!
//! 每个要上外网的 reqwest client 都经过 [`system`]；连本机、回环地址的 client 照旧
//! `no_proxy()`，不经过这里。

use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use base64::Engine as _;
use hyper_util::client::proxy::matcher::{Intercept, Matcher};
use url::Url;

/// 一份快照用多久：代理软件关掉或重新打开后，最多这么久（再加一次探测）就跟上。
const TTL: Duration = Duration::from_secs(5);
/// 回环上活着的代理几毫秒内就接受连接；Windows 对回环上没人听的端口要重试约 2 秒
/// 才报拒绝，不等到那时。
const LOOPBACK_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const REMOTE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// 给 client 装上系统代理：建连前确认代理连得上，连不上就直连。
///
/// 取代 reqwest 自动读系统代理（调用方不要再加别的代理）。
pub fn system(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .proxy(reqwest::Proxy::custom(route))
        .connector_layer(ProbeLayer)
}

/// 这个地址现在该走的系统代理（含账号密码）；没有配置、或代理连不上时为 `None`，即直连。
pub async fn proxy_for(url: &Url) -> Option<Url> {
    refresh().await;
    route(url)
}

/// 系统代理设置，和其中连不上的代理（`主机:端口`）。
#[derive(Clone)]
struct Snapshot {
    settings: Arc<Matcher>,
    down: Vec<String>,
    taken: Instant,
}

static SNAPSHOT: Mutex<Option<Snapshot>> = Mutex::new(None);

fn snapshot() -> Option<Snapshot> {
    SNAPSHOT.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

/// 这个地址按快照走哪个代理。[`refresh`] 总在它之前跑过；万一还没有快照，就按系统设置走。
fn route(url: &Url) -> Option<Url> {
    let uri: http::Uri = url.as_str().parse().ok()?;
    let Some(snapshot) = snapshot() else {
        return proxy_url(&read_settings().intercept(&uri)?);
    };
    let intercept = snapshot.settings.intercept(&uri)?;
    if endpoint(intercept.uri()).is_some_and(|key| snapshot.down.contains(&key)) {
        return None;
    }
    proxy_url(&intercept)
}

fn read_settings() -> Matcher {
    #[cfg(test)]
    if let Some(all) = tests::settings() {
        return Matcher::builder().all(all).build();
    }
    Matcher::from_system()
}

/// 同一时刻只有一次在读设置、探代理。
fn probing() -> &'static tokio::sync::Mutex<()> {
    static PROBING: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    PROBING.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 让快照跟上系统代理现在的样子，见模块注释。几个连接同时到这里只拍一次。
pub async fn refresh() {
    match snapshot() {
        Some(snapshot) if snapshot.taken.elapsed() < TTL => {}
        Some(snapshot) if !snapshot.down.is_empty() => {
            if let Ok(probing) = probing().try_lock() {
                tokio::spawn(async move {
                    take().await;
                    drop(probing);
                });
            }
        }
        _ => {
            let _probing = probing().lock().await;
            if snapshot().is_none_or(|snapshot| snapshot.taken.elapsed() >= TTL) {
                take().await;
            }
        }
    }
}

/// 读一遍系统代理设置、探一遍其中的代理，换下旧快照。代理连不上、又连上了，
/// 都在变的那一刻记一行日志，错误报告里就看得到。
async fn take() {
    let settings = Arc::new(read_settings());
    let configured = configured(&settings);
    let mut down = Vec::new();
    for key in &configured {
        if !probe(key).await {
            down.push(key.clone());
        }
    }
    let before = SNAPSHOT
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .replace(Snapshot { settings, down: down.clone(), taken: Instant::now() })
        .map(|snapshot| snapshot.down)
        .unwrap_or_default();
    for key in down.iter().filter(|key| !before.contains(key)) {
        tracing::warn!(proxy = key, "系统代理连不上，改为直连；代理软件可能没有打开");
    }
    for key in before.iter().filter(|key| configured.contains(key) && !down.contains(key)) {
        tracing::info!(proxy = key, "系统代理又连得上了，恢复走代理");
    }
}

/// 系统设置里 HTTP 和 HTTPS 用的代理地址。
fn configured(settings: &Matcher) -> Vec<String> {
    let mut found = Vec::new();
    for sample in ["http://kdj.invalid/", "https://kdj.invalid/"] {
        let key = settings
            .intercept(&http::Uri::from_static(sample))
            .and_then(|intercept| endpoint(intercept.uri()));
        if let Some(key) = key {
            if !found.contains(&key) {
                found.push(key);
            }
        }
    }
    found
}

/// 代理的 `主机:端口`；IPv6 写成 `[::1]:7890`，可以直接拿去连。
fn endpoint(uri: &http::Uri) -> Option<String> {
    let host = uri.host()?;
    let port = uri.port_u16().unwrap_or(match uri.scheme_str() {
        Some("https") => 443,
        Some("http") => 80,
        _ => 1080,
    });
    Some(format!("{host}:{port}"))
}

async fn probe(key: &str) -> bool {
    let host = key.rsplit_once(':').map_or(key, |(host, _)| host);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let wait = if host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    {
        LOOPBACK_PROBE_TIMEOUT
    } else {
        REMOTE_PROBE_TIMEOUT
    };
    matches!(
        tokio::time::timeout(wait, tokio::net::TcpStream::connect(key)).await,
        Ok(Ok(_))
    )
}

/// 代理的账号密码。HTTP 代理的在 Basic 头里，SOCKS 的是原文。
fn credentials(intercept: &Intercept) -> Option<(String, String)> {
    if let Some((user, password)) = intercept.raw_auth() {
        return Some((user.to_owned(), password.to_owned()));
    }
    let header = intercept.basic_auth()?.to_str().ok()?;
    let encoded = header.strip_prefix("Basic ")?;
    let decoded = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    let decoded = String::from_utf8(decoded).ok()?;
    let (user, password) = decoded.split_once(':')?;
    Some((user.to_owned(), password.to_owned()))
}

/// 交给 reqwest 的代理地址：匹配器拆开的账号密码放回地址里，reqwest 会再拆出来。
fn proxy_url(intercept: &Intercept) -> Option<Url> {
    let mut url = Url::parse(&intercept.uri().to_string()).ok()?;
    if let Some((user, password)) = credentials(intercept) {
        url.set_username(&user).ok()?;
        url.set_password(Some(&password)).ok()?;
    }
    Some(url)
}

/// 每次新建连接前先 [`refresh`]，让 [`route`] 用上新的探测结论。
/// 复用连接池里的连接不经过这里。
#[derive(Clone, Copy)]
struct ProbeLayer;

impl<S> tower_layer::Layer<S> for ProbeLayer {
    type Service = ProbeFirst<S>;

    fn layer(&self, inner: S) -> Self::Service {
        ProbeFirst { inner }
    }
}

#[derive(Clone)]
struct ProbeFirst<S> {
    inner: S,
}

impl<S, R> tower_service::Service<R> for ProbeFirst<S>
where
    S: tower_service::Service<R> + Clone + Send + 'static,
    S::Future: Send + 'static,
    R: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<S::Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, request: R) -> Self::Future {
        // 就绪的是 self.inner：带走它，留一个克隆给下一次 poll_ready。
        let fresh = self.inner.clone();
        let mut ready = std::mem::replace(&mut self.inner, fresh);
        Box::pin(async move {
            refresh().await;
            ready.call(request).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    static SETTINGS: Mutex<Option<String>> = Mutex::new(None);

    pub(super) fn settings() -> Option<String> {
        SETTINGS.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// 测试期间的系统代理设置；离开作用域时还原成真正的系统设置，别的测试不受影响。
    struct UseSettings;

    impl UseSettings {
        fn new(all: &str) -> Self {
            *SETTINGS.lock().unwrap() = Some(all.to_owned());
            *SNAPSHOT.lock().unwrap() = None;
            UseSettings
        }
    }

    impl Drop for UseSettings {
        fn drop(&mut self) {
            *SETTINGS.lock().unwrap_or_else(PoisonError::into_inner) = None;
            *SNAPSHOT.lock().unwrap_or_else(PoisonError::into_inner) = None;
        }
    }

    /// 让快照过期，就像过了 [`TTL`]。
    fn expire() {
        if let Some(snapshot) = SNAPSHOT.lock().unwrap().as_mut() {
            snapshot.taken = Instant::now().checked_sub(TTL).unwrap();
        }
    }

    async fn listen() -> (TcpListener, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        (listener, address)
    }

    /// 对每个请求都回 `body` 的 HTTP 服务；当代理用时它收到的是完整地址的请求。
    fn serve(listener: TcpListener, body: &'static str) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut buffer = [0u8; 4096];
                    if stream.read(&mut buffer).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                });
            }
        })
    }

    async fn fetch(origin: &str) -> String {
        // 每次新 client：连接池不留连接，每个请求都要重新建连。
        system(reqwest::Client::builder())
            .build()
            .unwrap()
            .get(format!("http://{origin}/"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn follows_the_proxy_app_quitting_and_reopening_on_the_same_port() {
        kdj_core::ensure_rustls_ring();
        let (origin, origin_address) = listen().await;
        let _origin = serve(origin, "direct");

        let (proxy, proxy_address) = listen().await;
        let proxy_task = serve(proxy, "proxy");
        let _settings = UseSettings::new(&format!("http://{proxy_address}"));
        assert_eq!(fetch(&origin_address).await, "proxy");

        // 代理软件退出了，系统设置还指着它的端口：快照过期后的第一个连接就直连。
        proxy_task.abort();
        let _ = proxy_task.await;
        expire();
        assert_eq!(fetch(&origin_address).await, "direct");

        // 它在同一个端口重新打开。快照过期后的第一个连接照旧直连，同时后台再探；
        // 后台探完，之后的连接回到代理。
        let _proxy = serve(TcpListener::bind(&proxy_address).await.unwrap(), "proxy");
        expire();
        assert_eq!(fetch(&origin_address).await, "direct");
        drop(probing().lock().await);
        assert_eq!(fetch(&origin_address).await, "proxy");
    }

    #[test]
    fn credentials_survive_the_round_trip_through_the_matcher() {
        let matcher = Matcher::builder()
            .all("http://us%40er:p%3Ass@127.0.0.1:7890")
            .build();
        let intercept = matcher
            .intercept(&http::Uri::from_static("https://music.163.com/"))
            .unwrap();
        assert_eq!(
            credentials(&intercept),
            Some(("us@er".to_owned(), "p:ss".to_owned()))
        );
        let url = proxy_url(&intercept).unwrap();
        let again = Matcher::builder().all(url.to_string()).build();
        let intercept = again
            .intercept(&http::Uri::from_static("https://music.163.com/"))
            .unwrap();
        assert_eq!(
            credentials(&intercept),
            Some(("us@er".to_owned(), "p:ss".to_owned()))
        );
        assert_eq!(endpoint(intercept.uri()).as_deref(), Some("127.0.0.1:7890"));
    }
}
