use rand::{rngs::OsRng, RngCore};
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
    net::{TcpListener, TcpStream, ToSocketAddrs},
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
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    token: Option<String>,
    nonce: Option<String>,
    address: Option<String>,
    fingerprint: Option<String>,
}
struct Running {
    bind: String,
    stop: Arc<AtomicBool>,
    code: Option<String>,
    fingerprint: String,
    thread: Option<thread::JoinHandle<()>>,
}
#[derive(Default)]
pub struct Peer {
    running: Mutex<Option<Running>>,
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
struct PinnedCertificate(String);
impl ServerCertVerifier for PinnedCertificate {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        if fingerprint(end_entity.as_ref()) == self.0 {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("peer fingerprint mismatch".into()))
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
fn serve(
    app: AppHandle,
    acceptor: Arc<ServerConfig>,
    stream: TcpStream,
    stop: Arc<AtomicBool>,
) -> Result<()> {
    let stream = DeadlineStream {
        stream,
        deadline: Instant::now() + TIMEOUT,
    };
    let connection = ServerConnection::new(acceptor).map_err(err)?;
    let mut s = StreamOwned::new(connection, stream);
    let (first, headers, n) = read_headers(&mut s)?;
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
            return response(&mut s, 404, &json!({"error":"not found"}));
        }
        let _g = peer.data.lock().map_err(err)?;
        let d = load(&app)?;
        if !authorized(&d, headers.get("authorization")) {
            return response(&mut s, 403, &json!({"error":"unauthorized"}));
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
        let mut running = peer.running.lock().map_err(err)?;
        let running = running.as_mut().ok_or("stopped")?;
        if d.token.is_some() {
            if d.nonce.as_deref() != Some(nonce) {
                return response(&mut s, 403, &json!({"error":"already paired"}));
            }
        } else {
            if running.code.as_deref() != Some(code) || nonce.len() != 64 {
                return response(&mut s, 403, &json!({"error":"invalid pairing code"}));
            }
            d.token = Some(random(32));
            d.nonce = Some(nonce.to_string());
            save(&app, &d)?;
            running.code = None;
        }
        return response(&mut s, 200, &json!({"token":d.token}));
    }
    let route = match path {
        "/peer/v1/bootstrap" => "bootstrap",
        "/peer/v1/sync" => "sync",
        _ => return response(&mut s, 404, &json!({"error":"not found"})),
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
    response(&mut s, 200, &result.map_err(err)?)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenResult {
    fingerprint: String,
    pairing_code: Option<String>,
}
#[tauri::command]
pub fn peer_listen(app: AppHandle, bind: String) -> Result<ListenResult> {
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
    if let Some(r) = running.as_ref() {
        if r.bind == bind {
            return Ok(ListenResult {
                fingerprint: r.fingerprint.clone(),
                pairing_code: r.code.clone(),
            });
        }
        return Err("already listening on another address".into());
    }
    let data = load(&app)?;
    if data.address.is_some() {
        return Err("this installation is paired as a client".into());
    }
    let listener = TcpListener::bind(&bind).map_err(err)?;
    listener.set_nonblocking(true).map_err(err)?;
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
    let code = if data.token.is_none() {
        Some(random(8))
    } else {
        None
    };
    let stop = Arc::new(AtomicBool::new(false));
    *running = Some(Running {
        bind,
        stop: stop.clone(),
        code: code.clone(),
        fingerprint: fp.clone(),
        thread: None,
    });
    let app = app.clone();
    let thread_stop = stop.clone();
    let active = Arc::new(AtomicUsize::new(0));
    let handle = thread::spawn(move || {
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
    });
    running.as_mut().unwrap().thread = Some(handle);
    Ok(ListenResult {
        fingerprint: fp,
        pairing_code: code,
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
fn call(address: &str, fp: &str, route: &str, body: &Value, token: Option<&str>) -> Result<Value> {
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
            fp.to_ascii_lowercase().replace(':', ""),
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
    let (status, _, body) = read_http(&mut s)?;
    let value: Value = serde_json::from_slice(&body).map_err(err)?;
    if !status.starts_with("HTTP/1.1 200 ") {
        return Err(value.to_string());
    }
    Ok(value)
}
#[tauri::command]
pub async fn peer_pair(
    app: AppHandle,
    address: String,
    fingerprint: String,
    pairing_code: String,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let peer = app.state::<Peer>();
        lock_process(&app, &peer)?;
        let _g = peer.data.lock().map_err(err)?;
        let mut d = load(&app)?;
        if peer.running.lock().map_err(err)?.is_some() || (d.token.is_some() && d.address.is_none())
        {
            return Err("this installation is a listener".into());
        }
        if d.address.as_deref() != Some(&address)
            || d.fingerprint.as_deref() != Some(&fingerprint)
            || d.nonce.is_none()
        {
            d = Data {
                address: Some(address.clone()),
                fingerprint: Some(fingerprint.clone()),
                nonce: Some(random(32)),
                token: None,
            };
            save(&app, &d)?;
        }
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
        let _g = peer.data.lock().map_err(err)?;
        let d = load(&app)?;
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
