//! Magic packets, status checks, MAC lookup and network scan.

use serde::{Deserialize, Serialize};
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::process::Command;
use std::sync::mpsc;
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Ports tried when ping gets no answer (Windows Firewall blocks ping by default).
/// RDP, file sharing, SSH, web.
pub const FALLBACK_PORTS: [u16; 4] = [3389, 445, 22, 80];

#[derive(Debug, Clone, Deserialize)]
pub struct Device {
    #[serde(default)]
    pub id: String,
    pub mac: String,
    /// IP address or host name.
    #[serde(default)]
    pub ip: String,
    /// Empty = worked out automatically.
    #[serde(default)]
    pub broadcast: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub check_port: Option<u16>,
    /// SecureOn password: 4 or 6 bytes in hex, empty = none.
    #[serde(default)]
    pub secureon: String,
}

fn default_port() -> u16 {
    9
}

fn command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// Parse "AA:BB:CC:DD:EE:FF", "AA-BB-…", "AABB.CCDD.EEFF" or "AABBCCDDEEFF".
pub fn parse_mac(mac: &str) -> Option<[u8; 6]> {
    let hex: String = mac.chars().filter(|c| !matches!(c, ':' | '-' | '.' | ' ')).collect();
    if hex.len() != 12 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 6];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn format_mac(mac: [u8; 6]) -> String {
    mac.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

/// SecureOn password, written like a MAC address: 6 bytes (or 4 on some cards).
pub fn parse_secureon(text: &str) -> Result<Option<Vec<u8>>, String> {
    let hex: String = text.chars().filter(|c| !matches!(c, ':' | '-' | '.' | ' ')).collect();
    if hex.is_empty() {
        return Ok(None);
    }
    if !(hex.len() == 8 || hex.len() == 12) || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("invalid-secureon".into());
    }
    Ok(Some((0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap()).collect()))
}

pub fn magic_packet(mac: [u8; 6]) -> Vec<u8> {
    let mut packet = vec![0xFF; 6];
    for _ in 0..16 {
        packet.extend_from_slice(&mac);
    }
    packet
}

/// An IPv4 address as is, or a host name looked up in DNS / on the local network.
pub fn resolve(host: &str) -> Option<Ipv4Addr> {
    let host = host.trim();
    if host.is_empty() {
        return None;
    }
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return Some(ip);
    }
    (host, 0).to_socket_addrs().ok()?.find_map(|a| match a.ip() {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(_) => None,
    })
}

/// Send the packet `repeat` times. `source` = local IP to send from, or None to let Windows choose.
pub fn send_packet(packet: &[u8], target: &str, port: u16, source: Option<&str>, repeat: u32) -> std::io::Result<()> {
    let bind_ip: Ipv4Addr = match source {
        Some(s) => s.parse().map_err(|_| std::io::Error::other("invalid source address"))?,
        None => Ipv4Addr::UNSPECIFIED,
    };
    let socket = UdpSocket::bind((bind_ip, 0))?;
    socket.set_broadcast(true)?;
    let target: Ipv4Addr = target.parse().map_err(|_| std::io::Error::other("invalid target address"))?;
    for _ in 0..repeat {
        socket.send_to(packet, (target, port))?;
    }
    Ok(())
}

/// A local network this PC is connected to.
#[derive(Debug, Clone, Copy)]
pub struct LocalNet {
    pub ip: Ipv4Addr,
    pub mask: Ipv4Addr,
}

impl LocalNet {
    pub fn contains(&self, ip: Ipv4Addr) -> bool {
        u32::from(ip) & u32::from(self.mask) == u32::from(self.ip) & u32::from(self.mask)
    }
    pub fn broadcast(&self) -> Ipv4Addr {
        Ipv4Addr::from(u32::from(self.ip) | !u32::from(self.mask))
    }
    pub fn prefix(&self) -> u32 {
        u32::from(self.mask).count_ones()
    }
}

pub fn local_networks() -> Vec<LocalNet> {
    let mut nets: Vec<LocalNet> = Vec::new();
    for iface in if_addrs::get_if_addrs().unwrap_or_default() {
        if iface.is_loopback() {
            continue;
        }
        if let if_addrs::IfAddr::V4(v4) = iface.addr {
            if !v4.ip.is_link_local() && !nets.iter().any(|n| n.ip == v4.ip) {
                nets.push(LocalNet { ip: v4.ip, mask: v4.netmask });
            }
        }
    }
    nets
}

pub fn local_ipv4_addresses() -> Vec<String> {
    local_networks().iter().map(|n| n.ip.to_string()).collect()
}

/// Broadcast address of the device's network: the real one if this PC is on the same
/// network, otherwise a guess that it is a /24 network (e.g. behind another router).
pub fn subnet_broadcast(ip: &str) -> Option<String> {
    let addr: Ipv4Addr = ip.parse().ok()?;
    if let Some(net) = local_networks().into_iter().find(|n| n.contains(addr)) {
        return Some(net.broadcast().to_string());
    }
    let o = addr.octets();
    Some(format!("{}.{}.{}.255", o[0], o[1], o[2]))
}

/// Send the magic packet via every common route (works across a second router too).
///
/// Targets: the broadcast set in Advanced (if any), 255.255.255.255 from every network
/// adapter, the device IP directly and the broadcast of its network; ports: the
/// configured WoL port, 9 and 7; each 3 times. UDP never confirms delivery, so sending
/// every variant is the only way to "try another port".
/// Returns how many sends worked (0 = nothing could be sent).
pub fn wake(device: &Device) -> Result<usize, String> {
    let mac = parse_mac(&device.mac).ok_or("invalid-mac")?;
    let mut packet = magic_packet(mac);
    if let Some(password) = parse_secureon(&device.secureon)? {
        packet.extend(password);
    }

    // (target, source)
    let mut routes: Vec<(String, Option<String>)> = Vec::new();
    let custom = device.broadcast.trim();
    if !custom.is_empty() {
        routes.push((custom.to_string(), None));
    }
    // With several adapters (VPN, Hyper-V…) Windows sends 255.255.255.255 out of only one,
    // so send it from each of them as well.
    routes.push(("255.255.255.255".into(), None));
    for src in local_ipv4_addresses() {
        routes.push(("255.255.255.255".into(), Some(src)));
    }
    if let Some(ip) = resolve(&device.ip) {
        routes.push((ip.to_string(), None));
        if let Some(b) = subnet_broadcast(&ip.to_string()) {
            routes.push((b, None));
        }
    }
    let mut ports = vec![device.port, 9, 7];
    dedup(&mut routes);
    dedup(&mut ports);

    let mut sent = 0;
    for (target, source) in &routes {
        for &port in &ports {
            if send_packet(&packet, target, port, source.as_deref(), 3).is_ok() {
                sent += 1;
            }
        }
    }
    Ok(sent)
}

pub fn dedup<T: PartialEq + Clone>(items: &mut Vec<T>) {
    let mut seen: Vec<T> = Vec::new();
    items.retain(|x| {
        if seen.contains(x) {
            false
        } else {
            seen.push(x.clone());
            true
        }
    });
}

pub fn ping(host: &str, timeout_ms: u32) -> bool {
    let mut cmd = command("ping");
    #[cfg(windows)]
    cmd.args(["-n", "1", "-w", &timeout_ms.to_string(), host]);
    #[cfg(not(windows))]
    cmd.args(["-c", "1", "-W", &(timeout_ms / 1000).max(1).to_string(), host]);
    match cmd.output() {
        // Windows returns 0 even for "Destination host unreachable", so look for TTL in the reply
        Ok(out) => String::from_utf8_lossy(&out.stdout).to_uppercase().contains("TTL="),
        Err(_) => false,
    }
}

/// True if the TCP port is open.
pub fn tcp_check(host: &str, port: u16, timeout_ms: u64) -> bool {
    let Ok(ip) = host.parse::<Ipv4Addr>() else { return false };
    TcpStream::connect_timeout(&SocketAddr::from((ip, port)), Duration::from_millis(timeout_ms)).is_ok()
}

/// True if the device answers on the port at all: an open port, or a "connection
/// refused" reply, which also means the device is running.
fn tcp_alive(ip: Ipv4Addr, port: u16, timeout_ms: u64) -> bool {
    match TcpStream::connect_timeout(&SocketAddr::from((ip, port)), Duration::from_millis(timeout_ms)) {
        Ok(_) => true,
        Err(e) => e.kind() == ErrorKind::ConnectionRefused,
    }
}

/// Online if it answers ping or any of the ports (the check port first, then the common
/// ones). All are tried at the same time; the first answer wins.
pub fn is_online(device: &Device) -> bool {
    let Some(ip) = resolve(&device.ip) else { return false };
    let mut ports: Vec<u16> = device.check_port.into_iter().chain(FALLBACK_PORTS).collect();
    dedup(&mut ports);

    let (tx, rx) = mpsc::channel();
    let ip_text = ip.to_string();
    {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let _ = tx.send(ping(&ip_text, 1000));
        });
    }
    for port in ports.iter().copied() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let _ = tx.send(tcp_alive(ip, port, 1000));
        });
    }
    drop(tx);
    rx.iter().any(|ok| ok)
}

// ---------- MAC lookup and network scan ----------

/// Entries of the Windows ARP table: (IP, MAC). Skips broadcast and multicast entries.
fn arp_table() -> Vec<(Ipv4Addr, [u8; 6])> {
    let Ok(out) = command("arp").arg("-a").output() else { return Vec::new() };
    parse_arp(&String::from_utf8_lossy(&out.stdout))
}

/// Reads the output of "arp -a". Only the IP and MAC columns are used, so it works in
/// every Windows language.
fn parse_arp(text: &str) -> Vec<(Ipv4Addr, [u8; 6])> {
    let mut entries = Vec::new();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let (Some(ip), Some(mac)) = (parts.next(), parts.next()) else { continue };
        let (Ok(ip), Some(mac)) = (ip.parse::<Ipv4Addr>(), parse_mac(mac)) else { continue };
        let multicast = mac[0] & 1 == 1; // also covers FF:FF:FF:FF:FF:FF
        if !multicast && mac != [0; 6] && !entries.iter().any(|(i, _)| *i == ip) {
            entries.push((ip, mac));
        }
    }
    entries
}

/// Sends a small UDP packet to each address. Windows has to find the MAC of each one
/// first (ARP), even if the device blocks ping, so they end up in the ARP table.
fn poke(addrs: &[Ipv4Addr]) {
    let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) else { return };
    for &ip in addrs {
        let _ = socket.send_to(&[0], (ip, 9));
    }
}

/// Finds the MAC address of a running device on the same network.
pub fn lookup_mac(host: &str) -> Result<Option<String>, String> {
    let ip = resolve(host).ok_or("not-found")?;
    let find = || arp_table().into_iter().find(|(i, _)| *i == ip).map(|(_, m)| format_mac(m));
    if let Some(mac) = find() {
        return Ok(Some(mac));
    }
    poke(&[ip]);
    let _ = ping(&ip.to_string(), 1000);
    Ok(find())
}

#[derive(Serialize)]
pub struct Found {
    pub ip: String,
    pub mac: String,
    pub name: String,
}

/// Finds the devices on the networks this PC is connected to (at most 1024 addresses
/// each; bigger networks are scanned around this PC's address).
pub fn scan() -> Vec<Found> {
    let nets = local_networks();
    let own: Vec<Ipv4Addr> = nets.iter().map(|n| n.ip).collect();
    let mut ranges: Vec<LocalNet> = Vec::new();
    for net in &nets {
        // 100.64.0.0/10 is used by VPNs such as Tailscale: no ARP there, nothing to find.
        if net.ip.octets()[0] == 100 && (64..128).contains(&net.ip.octets()[1]) {
            continue;
        }
        let net = if net.prefix() < 22 { LocalNet { ip: net.ip, mask: Ipv4Addr::new(255, 255, 252, 0) } } else { *net };
        if net.prefix() < 31 {
            ranges.push(net);
        }
    }
    let mut addrs: Vec<Ipv4Addr> = Vec::new();
    for net in &ranges {
        let first = u32::from(net.ip) & u32::from(net.mask);
        let last = u32::from(net.broadcast());
        addrs.extend((first + 1..last).map(Ipv4Addr::from).filter(|ip| !own.contains(ip)));
    }

    for _ in 0..2 {
        poke(&addrs);
        std::thread::sleep(Duration::from_millis(1000));
    }

    let entries: Vec<(Ipv4Addr, [u8; 6])> = arp_table()
        .into_iter()
        .filter(|(ip, _)| !own.contains(ip) && ranges.iter().any(|n| n.contains(*ip) && *ip != n.broadcast()))
        .collect();

    // Look up the names at the same time, and give up after 2 s: a name that can't be
    // found can take many seconds, and the device is still listed without one.
    let (tx, rx) = mpsc::channel();
    for (ip, _) in &entries {
        let (tx, ip) = (tx.clone(), *ip);
        std::thread::spawn(move || {
            if let Ok(name) = dns_lookup::lookup_addr(&IpAddr::V4(ip)) {
                if name.parse::<Ipv4Addr>().is_err() {
                    let _ = tx.send((ip, name));
                }
            }
        });
    }
    drop(tx);
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    let mut names: Vec<(Ipv4Addr, String)> = Vec::new();
    while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(entry) => names.push(entry),
            Err(_) => break,
        }
    }
    let mut found: Vec<Found> = entries
        .into_iter()
        .map(|(ip, mac)| Found {
            ip: ip.to_string(),
            mac: format_mac(mac),
            name: names.iter().find(|(i, _)| *i == ip).map(|(_, n)| n.clone()).unwrap_or_default(),
        })
        .collect();
    found.sort_by_key(|f| f.ip.parse::<Ipv4Addr>().map(u32::from).unwrap_or(0));
    found
}

/// Only letters, digits, dots and hyphens: a host name or an IPv4 address.
pub fn is_valid_host(host: &str) -> bool {
    !host.is_empty() && host.len() <= 253 && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') && !host.starts_with('-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_formats() {
        let want = Some([0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]);
        assert_eq!(parse_mac("AA:BB:CC:DD:EE:FF"), want);
        assert_eq!(parse_mac("aa-bb-cc-dd-ee-ff"), want);
        assert_eq!(parse_mac("AABB.CCDD.EEFF"), want);
        assert_eq!(parse_mac("AABBCCDDEEFF"), want);
        assert_eq!(parse_mac("AA:BB:CC:DD:EE"), None);
        assert_eq!(parse_mac("GG:BB:CC:DD:EE:FF"), None);
        assert_eq!(format_mac(want.unwrap()), "AA:BB:CC:DD:EE:FF");
    }

    #[test]
    fn packet() {
        let mac = [1, 2, 3, 4, 5, 6];
        let p = magic_packet(mac);
        assert_eq!(p.len(), 102);
        assert_eq!(&p[..6], &[0xFF; 6]);
        assert_eq!(&p[96..], &mac);
    }

    #[test]
    fn secureon() {
        assert_eq!(parse_secureon(""), Ok(None));
        assert_eq!(parse_secureon("01:02:03:04:05:06"), Ok(Some(vec![1, 2, 3, 4, 5, 6])));
        assert_eq!(parse_secureon("0A-0B-0C-0D"), Ok(Some(vec![10, 11, 12, 13])));
        assert!(parse_secureon("01:02:03").is_err());
        assert!(parse_secureon("zz:02:03:04").is_err());
    }

    #[test]
    fn networks() {
        let net = LocalNet { ip: Ipv4Addr::new(10, 10, 10, 110), mask: Ipv4Addr::new(255, 255, 255, 0) };
        assert_eq!(net.prefix(), 24);
        assert_eq!(net.broadcast(), Ipv4Addr::new(10, 10, 10, 255));
        assert!(net.contains(Ipv4Addr::new(10, 10, 10, 4)));
        assert!(!net.contains(Ipv4Addr::new(10, 10, 1, 4)));
        let wide = LocalNet { ip: Ipv4Addr::new(192, 168, 5, 7), mask: Ipv4Addr::new(255, 255, 252, 0) };
        assert_eq!(wide.broadcast(), Ipv4Addr::new(192, 168, 7, 255));
    }

    #[test]
    fn hosts() {
        assert!(is_valid_host("10.10.10.4"));
        assert!(is_valid_host("nas-server.local"));
        assert!(!is_valid_host(""));
        assert!(!is_valid_host("-x"));
        assert!(!is_valid_host("a b"));
        assert!(!is_valid_host("host;calc"));
        assert_eq!(resolve("10.0.0.1"), Some(Ipv4Addr::new(10, 0, 0, 1)));
        assert_eq!(resolve(""), None);
    }

    #[test]
    fn arp_output() {
        let text = "\r\nInterface: 192.168.1.10 --- 0x7\r\n  Internet Address      Physical Address      Type\r\n  \
            192.168.1.1           02-00-00-00-00-02     dynamic\r\n  \
            192.168.1.255         ff-ff-ff-ff-ff-ff     static\r\n  \
            224.0.0.22            01-00-5e-00-00-16     static\r\n";
        assert_eq!(parse_arp(text), vec![(Ipv4Addr::new(192, 168, 1, 1), [0x02, 0x00, 0x00, 0x00, 0x00, 0x02])]);
    }
}
