use rand::{rngs::OsRng, Rng, RngCore};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
    ClientConfig, ClientConnection, DigitallySignedStruct, ServerConfig, ServerConnection,
    SignatureScheme, StreamOwned,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    net::{IpAddr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_BODY: usize = 8 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn random(n: usize) -> String {
    let mut b = vec![0; n];
    OsRng.fill_bytes(&mut b);
    hex(&b)
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn fingerprint(cert: &[u8]) -> String {
    hex(&Sha256::digest(cert))
}
fn normalized_fingerprint(pin: &str) -> String {
    pin.to_ascii_lowercase().replace(':', "")
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    token: Option<String>,
    nonce: Option<String>,
    address: Option<String>,
    fingerprint: Option<String>,
    #[serde(default)]
    trusted: bool,
}

fn trusted_fingerprint<'a>(data: &'a Data, address: &str) -> Option<&'a str> {
    if (data.trusted || data.token.is_some()) && data.address.as_deref() == Some(address) {
        data.fingerprint.as_deref()
    } else {
        None
    }
}
struct Running {
    bind: String,
    stop: Arc<AtomicBool>,
    fingerprint: String,
    thread: Option<thread::JoinHandle<()>>,
}
struct PairingCode {
    value: String,
    created: Instant,
    failures: u8,
}
impl PairingCode {
    fn new() -> Self {
        Self {
            value: format!("{:06}", OsRng.gen_range(0..1_000_000)),
            created: Instant::now(),
            failures: 0,
        }
    }
    fn active(&self) -> bool {
        self.created.elapsed() < Duration::from_secs(300) && self.failures < 5
    }
    fn check(&mut self, value: &str) -> Result<()> {
        if !self.active() {
            return Err("pairing code expired or blocked".into());
        }
        if self.value != value {
            self.failures += 1;
            return Err(if self.active() {
                "invalid pairing code"
            } else {
                "pairing code expired or blocked"
            }
            .into());
        }
        Ok(())
    }
}
#[derive(Default)]
pub struct Peer {
    running: Mutex<Option<Running>>,
    code: Mutex<Option<PairingCode>>,
    data: Mutex<()>,
    process_lock: Mutex<Option<fs::File>>,
    pending: Mutex<HashMap<String, mpsc::Sender<Value>>>,
}
fn dir(app: &AppHandle) -> Result<PathBuf> {
    let p = app.path().app_data_dir().map_err(err)?.join("peer");
    fs::create_dir_all(&p).map_err(err)?;
    Ok(p)
}
fn lock_process(app: &AppHandle, peer: &Peer) -> Result<()> {
    use fs2::FileExt;
    let mut held = peer.process_lock.lock().map_err(err)?;
    if held.is_none() {
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(dir(app)?.join("lock"))
            .map_err(err)?;
        file.try_lock_exclusive()
            .map_err(|_| "peer data is already in use by another application instance")?;
        *held = Some(file);
    }
    Ok(())
}
fn load(app: &AppHandle) -> Result<Data> {
    let p = dir(app)?.join("credentials.json");
    match fs::read(p) {
        Ok(b) => serde_json::from_slice(&b).map_err(err),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Data::default()),
        Err(e) => Err(err(e)),
    }
}
fn save(app: &AppHandle, data: &Data) -> Result<()> {
    let p = dir(app)?.join("credentials.json");
    let tmp = p.with_extension("tmp");
    write_private(&tmp, &serde_json::to_vec(data).map_err(err)?)?;
    fs::rename(tmp, p).map_err(err)
}
fn write_private(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(err)?;
    }
    file.write_all(bytes).map_err(err)
}
#[derive(Serialize, Deserialize)]
struct Identity {
    certificate: Vec<u8>,
    private_key: Vec<u8>,
}
fn identity(app: &AppHandle) -> Result<Identity> {
    let d = dir(app)?;
    let path = d.join("identity.json");
    if path.exists() {
        return serde_json::from_slice(&fs::read(path).map_err(err)?).map_err(err);
    }
    let generated = rcgen::generate_simple_self_signed(vec!["ergasia-peer".into()]).map_err(err)?;
    let identity = Identity {
        certificate: generated.cert.der().to_vec(),
        private_key: generated.key_pair.serialize_der(),
    };
    let tmp = d.join("identity.tmp");
    write_private(&tmp, &serde_json::to_vec(&identity).map_err(err)?)?;
    fs::rename(tmp, path).map_err(err)?;
    Ok(identity)
}
#[derive(Debug)]
struct PinnedCertificate(Option<String>);
impl ServerCertVerifier for PinnedCertificate {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        if self
            .0
            .as_ref()
            .is_some_and(|pin| fingerprint(end_entity.as_ref()) != *pin)
        {
            Err(rustls::Error::General("peer fingerprint mismatch".into()))
        } else {
            Ok(ServerCertVerified::assertion())
        }
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}
fn read_headers(s: &mut impl Read) -> Result<(String, HashMap<String, String>, usize)> {
    let mut buf = Vec::new();
    let mut one = [0];
    while !buf.ends_with(b"\r\n\r\n") {
        if buf.len() >= 16384 {
            return Err("headers too large".into());
        }
        s.read_exact(&mut one).map_err(err)?;
        buf.push(one[0]);
    }
    let text = std::str::from_utf8(&buf).map_err(err)?;
    let mut lines = text.split("\r\n");
    let first = lines.next().ok_or("missing request")?.to_string();
    let mut headers = HashMap::new();
    for l in lines.filter(|l| !l.is_empty()) {
        let (k, v) = l.split_once(':').ok_or("invalid header")?;
        let k = k.to_ascii_lowercase();
        if headers.insert(k, v.trim().to_string()).is_some() {
            return Err("duplicate header".into());
        }
    }
    if headers.contains_key("transfer-encoding") {
        return Err("transfer encoding unsupported".into());
    }
    let n: usize = headers
        .get("content-length")
        .ok_or("missing content length")?
        .parse()
        .map_err(err)?;
    if n > MAX_BODY {
        return Err("body too large".into());
    }
    Ok((first, headers, n))
}
fn read_http(s: &mut impl Read) -> Result<(String, HashMap<String, String>, Vec<u8>)> {
    let (first, headers, n) = read_headers(s)?;
    let mut body = vec![0; n];
    s.read_exact(&mut body).map_err(err)?;
    Ok((first, headers, body))
}
fn response(s: &mut impl Write, status: u16, value: &Value) -> Result<()> {
    let b = serde_json::to_vec(value).map_err(err)?;
    if b.len() > MAX_BODY {
        return Err("body too large".into());
    }
    write!(s,"HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",b.len()).map_err(err)?;
    s.write_all(&b).map_err(err)
}
#[derive(Debug)]
struct DeadlineStream {
    stream: TcpStream,
    deadline: Instant,
}
impl DeadlineStream {
    fn remaining(&self) -> std::io::Result<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::TimedOut, "request deadline exceeded")
            })
    }
}
impl Read for DeadlineStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.stream.set_read_timeout(Some(self.remaining()?))?;
        self.stream.read(buf)
    }
}
impl Write for DeadlineStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.stream.set_write_timeout(Some(self.remaining()?))?;
        self.stream.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}
struct ConnectionGuard(Arc<AtomicUsize>);
impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}
const MAX_CONNECTIONS: usize = 16;
fn authorized(data: &Data, authorization: Option<&String>) -> bool {
    let expected = if data.address.is_none() {
        data.token.as_ref().map(|token| format!("Bearer {token}"))
    } else {
        None
    };
    expected.is_some() && authorization == expected.as_ref()
}
fn blocking_stream(stream: TcpStream) -> Result<TcpStream> {
    stream.set_nonblocking(false).map_err(err)?;
    Ok(stream)
}
fn serve(
    app: AppHandle,
    acceptor: Arc<ServerConfig>,
    stream: TcpStream,
    stop: Arc<AtomicBool>,
) -> Result<()> {
    let stream = blocking_stream(stream)?;
    let stream = DeadlineStream {
        stream,
        deadline: Instant::now() + TIMEOUT,
    };
    let connection = ServerConnection::new(acceptor).map_err(err)?;
    let mut s = StreamOwned::new(connection, stream);
    let result = serve_request(&app, &mut s, &stop);
    s.conn.send_close_notify();
    let close_result = s.flush().map_err(err);
    result.and(close_result)
}
fn serve_request(
    app: &AppHandle,
    s: &mut StreamOwned<ServerConnection, DeadlineStream>,
    stop: &AtomicBool,
) -> Result<()> {
    let (first, headers, n) = read_headers(s)?;
    let path = first
        .strip_prefix("POST ")
        .and_then(|v| v.strip_suffix(" HTTP/1.1"))
        .ok_or("invalid request")?;
    let peer = app.state::<Peer>();
    if stop.load(Ordering::SeqCst) {
        return Err("stopped".into());
    }
    if path != "/peer/v1/pair" {
        if path != "/peer/v1/bootstrap" && path != "/peer/v1/sync" {
            return response(s, 404, &json!({"error":"not found"}));
        }
        let _g = peer.data.lock().map_err(err)?;
        let d = load(&app)?;
        if !authorized(&d, headers.get("authorization")) {
            return response(s, 403, &json!({"error":"unauthorized"}));
        }
    }
    if path == "/peer/v1/pair" && n > 4096 {
        return Err("pairing body too large".into());
    }
    let mut body = vec![0; n];
    s.read_exact(&mut body).map_err(err)?;
    let value: Value = serde_json::from_slice(&body).map_err(err)?;
    if stop.load(Ordering::SeqCst) {
        return Err("stopped".into());
    }
    if path == "/peer/v1/pair" {
        let _guard = peer.data.lock().map_err(err)?;
        let mut d = load(&app)?;
        let nonce = value
            .get("nonce")
            .and_then(Value::as_str)
            .ok_or("missing nonce")?;
        let code = value
            .get("pairingCode")
            .and_then(Value::as_str)
            .ok_or("missing code")?;
        let running = peer.running.lock().map_err(err)?;
        running.as_ref().ok_or("stopped")?;
        if d.token.is_some() {
            if d.nonce.as_deref() != Some(nonce) {
                return response(s, 403, &json!({"error":"already paired"}));
            }
        } else {
            let mut pairing = peer.code.lock().map_err(err)?;
            let result = match pairing.as_mut() {
                Some(pairing) => pairing.check(code),
                None => Err("pairing code expired or blocked".into()),
            };
            if let Err(error) = result {
                return response(s, 403, &json!({"error":error}));
            }
            if nonce.len() != 64 {
                return response(s, 403, &json!({"error":"invalid pairing code"}));
            }
            d.token = Some(random(32));
            d.nonce = Some(nonce.to_string());
            save(&app, &d)?;
            *pairing = None;
        }
        return response(s, 200, &json!({"token":d.token}));
    }
    let route = match path {
        "/peer/v1/bootstrap" => "bootstrap",
        "/peer/v1/sync" => "sync",
        _ => return response(s, 404, &json!({"error":"not found"})),
    };
    let id = random(16);
    let (tx, rx) = mpsc::channel();
    peer.pending.lock().map_err(err)?.insert(id.clone(), tx);
    if let Err(e) = app.emit_to(
        "main",
        "peer-request",
        json!({"requestId":id,"route":route,"body":value}),
    ) {
        peer.pending.lock().map_err(err)?.remove(&id);
        return Err(err(e));
    }
    let result = rx.recv_timeout(TIMEOUT);
    peer.pending.lock().map_err(err)?.remove(&id);
    response(s, 200, &result.map_err(err)?)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenResult {
    fingerprint: String,
    pairing_code: Option<String>,
    address: String,
}
fn listen_address(bind: &str) -> Result<SocketAddr> {
    let bind = bind.trim();
    if bind.is_empty() {
        return Err("listen address is empty".into());
    }
    let address = if let Ok(ip) = bind.parse::<IpAddr>() {
        SocketAddr::new(ip, 39443)
    } else {
        bind.to_socket_addrs()
            .map_err(err)?
            .next()
            .ok_or("invalid listen address")?
    };
    if address.port() == 0 {
        return Err("listen port must not be zero".into());
    }
    Ok(address)
}
fn open_listener(address: SocketAddr) -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind(address)?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn listener_may_overlap(old: &str, address: SocketAddr, error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{AddrInUse, PermissionDenied};
    matches!(error.kind(), AddrInUse | PermissionDenied)
        && old.parse::<SocketAddr>().is_ok_and(|old| {
            old.port() == address.port()
                && (old.ip().is_unspecified() || address.ip().is_unspecified())
        })
}

fn start_listener(
    app: &AppHandle,
    listener: TcpListener,
    acceptor: Arc<ServerConfig>,
    stop: Arc<AtomicBool>,
) -> thread::JoinHandle<()> {
    let app = app.clone();
    let thread_stop = stop.clone();
    let active = Arc::new(AtomicUsize::new(0));
    thread::spawn(move || {
        while !thread_stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    if active
                        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                            (n < MAX_CONNECTIONS).then_some(n + 1)
                        })
                        .is_err()
                    {
                        continue;
                    }
                    let guard = ConnectionGuard(active.clone());
                    let connection_stop = thread_stop.clone();
                    let a = app.clone();
                    let ac = acceptor.clone();
                    thread::spawn(move || {
                        let _guard = guard;
                        if let Err(e) = serve(a, ac, stream, connection_stop) {
                            log::warn!("peer request: {e}");
                        }
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(50))
                }
                Err(_) => break,
            }
        }
        thread_stop.store(true, Ordering::SeqCst);
    })
}
#[tauri::command]
pub fn peer_listen(
    app: AppHandle,
    bind: String,
    replace: Option<bool>,
    renew_code: Option<bool>,
) -> Result<ListenResult> {
    let address = listen_address(&bind)?;
    let peer = app.state::<Peer>();
    lock_process(&app, &peer)?;
    let _data_guard = peer.data.lock().map_err(err)?;
    let mut running = peer.running.lock().map_err(err)?;
    if running
        .as_ref()
        .is_some_and(|r| r.stop.load(Ordering::SeqCst))
    {
        if let Some(handle) = running.take().and_then(|r| r.thread) {
            handle.join().map_err(|_| "listener thread failed")?;
        }
    }
    let data = load(&app)?;
    let mut pairing = peer.code.lock().map_err(err)?;
    if data.token.is_none()
        && (pairing.is_none()
            || (renew_code.unwrap_or(false) && pairing.as_ref().is_some_and(|c| !c.active())))
    {
        let mut next = PairingCode::new();
        while pairing
            .as_ref()
            .is_some_and(|current| current.value == next.value)
        {
            next = PairingCode::new();
        }
        *pairing = Some(next);
    }
    let visible_code = pairing
        .as_ref()
        .filter(|c| c.active())
        .map(|c| c.value.clone());
    if let Some(r) = running.as_ref() {
        if r.bind == address.to_string() {
            return Ok(ListenResult {
                fingerprint: r.fingerprint.clone(),
                pairing_code: if data.token.is_none() {
                    visible_code
                } else {
                    None
                },
                address: r.bind.clone(),
            });
        }
        if !replace.unwrap_or(false) {
            return Err("already listening on another address".into());
        }
    }
    if data.address.is_some() {
        return Err("this installation is paired as a client".into());
    }
    let identity = identity(&app)?;
    let fp = fingerprint(&identity.certificate);
    let acceptor = Arc::new(
        ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(identity.certificate)],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.private_key)),
            )
            .map_err(err)?,
    );
    // Binding first avoids interrupting the existing listener except for overlapping endpoints.
    let first_attempt = open_listener(address);
    let listener = match first_attempt {
        Ok(listener) => {
            if let Some(mut old) = running.take() {
                old.stop.store(true, Ordering::SeqCst);
                if let Some(handle) = old.thread.take() {
                    handle.join().map_err(|_| "listener thread failed")?;
                }
            }
            listener
        }
        Err(first_error)
            if running
                .as_ref()
                .is_some_and(|old| listener_may_overlap(&old.bind, address, &first_error)) =>
        {
            let mut old = running.take().unwrap();
            old.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = old.thread.take() {
                handle.join().map_err(|_| "listener thread failed")?;
            }
            match open_listener(address) {
                Ok(listener) => listener,
                Err(e) => {
                    match listen_address(&old.bind).and_then(|old_address| open_listener(old_address).map_err(err)) {
                        Ok(listener) => {
                            let stop = Arc::new(AtomicBool::new(false));
                            old.thread = Some(start_listener(&app, listener, acceptor.clone(), stop.clone()));
                            old.stop = stop;
                            *running = Some(old);
                            return Err(format!("cannot listen on {address}: {e}; previous listener restored"));
                        }
                        Err(restore) => return Err(format!("cannot listen on {address}: {e}; failed to restore previous listener: {restore}")),
                    }
                }
            }
        }
        Err(e) => return Err(format!("cannot listen on {address}: {e}")),
    };
    let actual = listener.local_addr().map_err(err)?.to_string();
    let code = if data.token.is_none() {
        visible_code
    } else {
        None
    };
    let stop = Arc::new(AtomicBool::new(false));
    let handle = start_listener(&app, listener, acceptor, stop.clone());
    *running = Some(Running {
        bind: actual.clone(),
        stop,
        fingerprint: fp.clone(),
        thread: Some(handle),
    });
    Ok(ListenResult {
        fingerprint: fp,
        pairing_code: code,
        address: actual,
    })
}
#[tauri::command]
pub fn peer_stop(app: AppHandle) -> Result<()> {
    if let Some(r) = app.state::<Peer>().running.lock().map_err(err)?.take() {
        r.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = r.thread {
            handle.join().map_err(|_| "listener thread failed")?;
        }
    }
    Ok(())
}
fn connect_tls(
    address: &str,
    pin: Option<&str>,
) -> Result<StreamOwned<ClientConnection, DeadlineStream>> {
    let addr = address
        .to_socket_addrs()
        .map_err(err)?
        .next()
        .ok_or("invalid address")?;
    let stream = TcpStream::connect_timeout(&addr, TIMEOUT).map_err(err)?;
    let stream = DeadlineStream {
        stream,
        deadline: Instant::now() + TIMEOUT,
    };
    let config = ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedCertificate(
            pin.map(normalized_fingerprint),
        )))
        .with_no_client_auth();
    let connection = ClientConnection::new(
        Arc::new(config),
        ServerName::try_from("ergasia-peer")
            .map_err(err)?
            .to_owned(),
    )
    .map_err(err)?;
    let mut s = StreamOwned::new(connection, stream);
    while s.conn.is_handshaking() {
        s.conn.complete_io(&mut s.sock).map_err(err)?;
    }
    Ok(s)
}

fn call(address: &str, fp: &str, route: &str, body: &Value, token: Option<&str>) -> Result<Value> {
    let mut s = connect_tls(address, Some(fp))?;
    let data = serde_json::to_vec(body).map_err(err)?;
    if data.len() > MAX_BODY {
        return Err("body too large".into());
    }
    write!(s,"POST /peer/v1/{route} HTTP/1.1\r\nHost: ergasia-peer\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",data.len()).map_err(err)?;
    if let Some(t) = token {
        write!(s, "Authorization: Bearer {t}\r\n").map_err(err)?;
    }
    write!(s, "\r\n").map_err(err)?;
    s.write_all(&data).map_err(err)?;
    let reply = read_http(&mut s).map_err(|e| {
        format!("peer reply interrupted or invalid: {e}; check the peer connection and retry")
    });
    s.conn.send_close_notify();
    let _ = s.flush();
    let (status, _, body) = reply?;
    let value: Value = serde_json::from_slice(&body).map_err(err)?;
    if !status.starts_with("HTTP/1.1 200 ") {
        return Err(value.to_string());
    }
    Ok(value)
}
#[derive(Serialize)]
pub struct ProbeResult {
    fingerprint: String,
    trusted: bool,
}

fn probe(address: &str, pin: Option<&str>) -> Result<String> {
    let mut stream = connect_tls(address, pin)?;
    let digest = stream
        .conn
        .peer_certificates()
        .and_then(|certs| certs.first())
        .map(|cert| fingerprint(cert.as_ref()))
        .ok_or("missing peer certificate")?;
    stream.conn.send_close_notify();
    let _ = stream.flush();
    Ok(digest)
}

#[tauri::command]
pub async fn peer_probe(app: AppHandle, address: String) -> Result<ProbeResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let peer = app.state::<Peer>();
        lock_process(&app, &peer)?;
        let data = {
            let _guard = peer.data.lock().map_err(err)?;
            load(&app)?
        };
        let pin = trusted_fingerprint(&data, &address);
        let fingerprint = probe(&address, pin)?;
        Ok(ProbeResult {
            fingerprint,
            trusted: pin.is_some(),
        })
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub fn peer_set_address(app: AppHandle, address: String) -> Result<String> {
    let address = address.trim().to_string();
    if address.is_empty() || address.chars().any(char::is_whitespace) {
        return Err("invalid peer address".into());
    }
    let (_, port) = address
        .rsplit_once(':')
        .ok_or("peer address must include a port")?;
    if port.parse::<u16>().ok().filter(|p| *p != 0).is_none() {
        return Err("invalid peer port".into());
    }
    if address.starts_with('[') {
        address.parse::<SocketAddr>().map_err(err)?;
    } else if address.matches(':').count() != 1 || address.starts_with(':') {
        return Err("invalid peer address; bracket IPv6 addresses".into());
    }
    let peer = app.state::<Peer>();
    lock_process(&app, &peer)?;
    let _guard = peer.data.lock().map_err(err)?;
    let mut data = load(&app)?;
    if data.address.is_none()
        || data.token.is_none()
        || data.nonce.is_none()
        || data.fingerprint.is_none()
    {
        return Err("not paired as a connector".into());
    }
    data.address = Some(address.clone());
    save(&app, &data)?;
    Ok(address)
}
#[tauri::command]
pub async fn peer_pair(
    app: AppHandle,
    address: String,
    fingerprint: String,
    pairing_code: String,
) -> Result<()> {
    let fingerprint = normalized_fingerprint(&fingerprint);
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("invalid fingerprint".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let peer = app.state::<Peer>();
        lock_process(&app, &peer)?;
        let _g = peer.data.lock().map_err(err)?;
        let mut d = load(&app)?;
        if peer.running.lock().map_err(err)?.is_some() || (d.token.is_some() && d.address.is_none())
        {
            return Err("this installation is a listener".into());
        }
        if d.token.is_some() && d.address.as_deref() != Some(&address) {
            return Err("already paired as a connector".into());
        }
        let trusted = trusted_fingerprint(&d, &address);
        if trusted.is_some_and(|fp| normalized_fingerprint(fp) != fingerprint) {
            return Err("peer fingerprint mismatch".into());
        }
        if d.token.is_some() {
            return trusted
                .map(|_| ())
                .ok_or_else(|| "missing trusted certificate".into());
        }
        let same_peer = d.address.as_deref() == Some(&address)
            && d.fingerprint
                .as_ref()
                .is_some_and(|fp| normalized_fingerprint(fp) == fingerprint);
        if !same_peer || d.nonce.is_none() {
            d = Data {
                address: Some(address.clone()),
                fingerprint: Some(fingerprint.clone()),
                nonce: Some(random(32)),
                token: None,
                trusted: true,
            };
        }
        d.trusted = true;
        save(&app, &d)?;
        let v = call(
            &address,
            &fingerprint,
            "pair",
            &json!({"nonce":d.nonce,"pairingCode":pairing_code}),
            None,
        )?;
        d.token = Some(
            v.get("token")
                .and_then(Value::as_str)
                .ok_or("missing token")?
                .to_string(),
        );
        save(&app, &d)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub async fn peer_request(app: AppHandle, route: String, body: Value) -> Result<Value> {
    if route != "bootstrap" && route != "sync" {
        return Err("invalid route".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let peer = app.state::<Peer>();
        lock_process(&app, &peer)?;
        let d = {
            let _guard = peer.data.lock().map_err(err)?;
            load(&app)?
        };
        let v = call(
            d.address.as_deref().ok_or("not paired")?,
            d.fingerprint.as_deref().ok_or("not paired")?,
            &route,
            &body,
            Some(d.token.as_deref().ok_or("not paired")?),
        )?;
        if v.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(v.get("value").cloned().unwrap_or(Value::Null))
        } else {
            Err(v
                .get("error")
                .map(Value::to_string)
                .unwrap_or_else(|| "invalid response".into()))
        }
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub fn peer_respond(state: State<'_, Peer>, request_id: String, response: Value) -> Result<()> {
    let tx = state
        .pending
        .lock()
        .map_err(err)?
        .remove(&request_id)
        .ok_or("unknown request")?;
    tx.send(response).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn listen_addresses_accept_default_and_explicit_ports() {
        assert_eq!(
            listen_address("127.0.0.1").unwrap().to_string(),
            "127.0.0.1:39443"
        );
        assert_eq!(listen_address("::1").unwrap().to_string(), "[::1]:39443");
        assert_eq!(
            listen_address("[::1]:1234").unwrap().to_string(),
            "[::1]:1234"
        );
        assert!(listen_address("").is_err());
        assert!(listen_address("127.0.0.1:0").is_err());
    }
    #[test]
    fn accepted_nonblocking_stream_waits_for_request() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let writer = thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            thread::sleep(Duration::from_millis(50));
            stream.write_all(b"x").unwrap();
        });
        let (stream, _) = listener.accept().unwrap();
        stream.set_nonblocking(true).unwrap();
        let mut stream = blocking_stream(stream).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        assert_eq!(byte, *b"x");
        writer.join().unwrap();
    }
    #[test]
    fn rejects_truncated_http_body() {
        let mut reply = &b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n{}"[..];
        assert!(read_http(&mut reply).is_err());
    }
    #[test]
    fn rejects_ambiguous_and_oversized_http() {
        let mut duplicate =
            &b"POST / HTTP/1.1\r\nContent-Length: 0\r\ncontent-length: 0\r\n\r\n"[..];
        assert!(read_http(&mut duplicate).is_err());
        let input = format!(
            "POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY + 1
        );
        assert!(read_http(&mut input.as_bytes()).is_err());
    }
    #[test]
    fn pinned_tls_rejects_wrong_certificate_before_request() {
        let generated = rcgen::generate_simple_self_signed(vec!["ergasia-peer".into()]).unwrap();
        let config = Arc::new(
            ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(
                    vec![generated.cert.der().clone()],
                    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
                        generated.key_pair.serialize_der(),
                    )),
                )
                .unwrap(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let connection = ServerConnection::new(config).unwrap();
            let mut tls = StreamOwned::new(connection, stream);
            let mut bytes = [0; 128];
            assert!(!matches!(tls.read(&mut bytes), Ok(n) if n > 0));
        });
        let result = call(
            &address,
            &"00".repeat(32),
            "pair",
            &json!({"secret":"must not be sent"}),
            None,
        );
        assert!(result.is_err());
        server.join().unwrap();
    }
    #[test]
    fn probe_only_handshakes_and_checks_known_pin() {
        let generated = rcgen::generate_simple_self_signed(vec!["ergasia-peer".into()]).unwrap();
        let expected = fingerprint(generated.cert.der());
        let config = Arc::new(
            ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(
                    vec![generated.cert.der().clone()],
                    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
                        generated.key_pair.serialize_der(),
                    )),
                )
                .unwrap(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (stream, _) = listener.accept().unwrap();
                let stream = blocking_stream(stream).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut tls =
                    StreamOwned::new(ServerConnection::new(config.clone()).unwrap(), stream);
                let mut bytes = [0; 128];
                assert!(!matches!(tls.read(&mut bytes), Ok(n) if n > 0));
            }
        });
        assert_eq!(probe(&address, None).unwrap(), expected);
        assert_eq!(probe(&address, Some(&expected)).unwrap(), expected);
        assert!(probe(&address, Some(&"00".repeat(32)))
            .unwrap_err()
            .contains("peer fingerprint mismatch"));
        server.join().unwrap();
    }
    #[test]
    fn pairing_code_expires_and_blocks_after_five_failures() {
        let mut code = PairingCode::new();
        assert_eq!(code.value.len(), 6);
        for _ in 0..4 {
            assert_eq!(code.check("wrong").unwrap_err(), "invalid pairing code");
        }
        assert_eq!(
            code.check("wrong").unwrap_err(),
            "pairing code expired or blocked"
        );
        let value = code.value.clone();
        assert_eq!(
            code.check(&value).unwrap_err(),
            "pairing code expired or blocked"
        );
        let mut expired = PairingCode::new();
        expired.created -= Duration::from_secs(300);
        let value = expired.value.clone();
        assert_eq!(
            expired.check(&value).unwrap_err(),
            "pairing code expired or blocked"
        );
    }
    #[test]
    fn only_confirmed_or_paired_endpoints_have_a_trusted_fingerprint() {
        let mut data: Data = serde_json::from_value(json!({
            "address": "peer-a:39443",
            "fingerprint": "existing-fingerprint"
        }))
        .unwrap();
        assert_eq!(trusted_fingerprint(&data, "peer-a:39443"), None);
        data.trusted = true;
        assert_eq!(
            trusted_fingerprint(&data, "peer-a:39443"),
            Some("existing-fingerprint")
        );
        assert_eq!(trusted_fingerprint(&data, "peer-b:39443"), None);
        data.trusted = false;
        data.token = Some("existing-token".into());
        assert_eq!(
            trusted_fingerprint(&data, "peer-a:39443"),
            Some("existing-fingerprint")
        );
    }
    #[test]
    fn connection_guard_releases_capacity() {
        let active = Arc::new(AtomicUsize::new(1));
        drop(ConnectionGuard(active.clone()));
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }
    #[test]
    fn listener_authentication_requires_its_own_token() {
        let mut data = Data {
            token: Some("secret".into()),
            ..Data::default()
        };
        assert!(authorized(&data, Some(&"Bearer secret".into())));
        assert!(!authorized(&data, Some(&"Bearer wrong".into())));
        assert!(!authorized(&data, None));
        data.address = Some("client:1234".into());
        assert!(!authorized(&data, Some(&"Bearer secret".into())));
    }
}
