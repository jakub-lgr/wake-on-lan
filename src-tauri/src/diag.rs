//! Diagnostics: send the magic packet in every variant and wait for the device.
//! Progress is reported to the UI as "diag" events; the UI translates them.

use crate::network::{dedup, local_ipv4_addresses, magic_packet, parse_mac, ping, resolve, send_packet, subnet_broadcast, tcp_check};
use serde::Serialize;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const TIMEOUT_S: u64 = 180;
const POLL_S: u64 = 5;
const PORTS: [u16; 5] = [445, 3389, 139, 135, 22];

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiagEvent {
    Sent { src: String, target: String, port: u16 },
    Error { src: String, target: String, port: u16, err: String },
    Poll { secs: u64, ping: bool, ports: Vec<u16> },
    Ok { secs: u64 },
    Timeout { secs: u64 },
    Stopped,
    Finished,
}

pub fn run(app: AppHandle, stop: Arc<AtomicBool>, mac: String, ip: String, source: Option<String>) -> Result<(), String> {
    let mac = parse_mac(&mac).ok_or("invalid-mac")?;
    let ip_addr: Ipv4Addr = resolve(&ip).ok_or("invalid-ip")?;
    let ip = ip_addr.to_string();
    stop.store(false, Ordering::SeqCst);

    std::thread::spawn(move || {
        let emit = |e: DiagEvent| {
            let _ = app.emit("diag", e);
        };
        run_inner(&stop, mac, &ip, source, &emit);
        emit(DiagEvent::Finished);
    });
    Ok(())
}

fn run_inner(stop: &AtomicBool, mac: [u8; 6], ip: &str, source: Option<String>, emit: &dyn Fn(DiagEvent)) {
    let packet = magic_packet(mac);
    let locals = local_ipv4_addresses();
    // None = let Windows choose ("auto")
    let sources: Vec<Option<String>> = match source {
        Some(s) => vec![Some(s)],
        None => std::iter::once(None).chain(locals.iter().cloned().map(Some)).collect(),
    };

    let mut targets: Vec<String> = Vec::new();
    targets.extend(subnet_broadcast(ip));
    targets.push(ip.to_string());
    targets.push("255.255.255.255".into());
    for s in sources.iter().flatten() {
        targets.extend(subnet_broadcast(s));
    }
    if let Some(first) = ip.split('.').next() {
        targets.push(format!("{first}.255.255.255"));
    }
    dedup(&mut targets);

    for src in &sources {
        for target in &targets {
            for port in [9u16, 7, 0] {
                if stop.load(Ordering::SeqCst) {
                    emit(DiagEvent::Stopped);
                    return;
                }
                let name = src.clone().unwrap_or_default();
                match send_packet(&packet, target, port, src.as_deref(), 3) {
                    Ok(()) => emit(DiagEvent::Sent { src: name, target: target.clone(), port }),
                    Err(e) => emit(DiagEvent::Error { src: name, target: target.clone(), port, err: e.to_string() }),
                }
            }
        }
    }

    let start = Instant::now();
    while start.elapsed().as_secs() < TIMEOUT_S {
        let ping_ok = ping(ip, 800);
        let open: Vec<u16> = PORTS.iter().copied().filter(|&p| tcp_check(ip, p, 800)).collect();
        let secs = start.elapsed().as_secs();
        let responds = ping_ok || !open.is_empty();
        emit(DiagEvent::Poll { secs, ping: ping_ok, ports: open });
        if responds {
            emit(DiagEvent::Ok { secs });
            return;
        }
        for _ in 0..(POLL_S * 10) {
            if stop.load(Ordering::SeqCst) {
                emit(DiagEvent::Stopped);
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    emit(DiagEvent::Timeout { secs: TIMEOUT_S });
}
