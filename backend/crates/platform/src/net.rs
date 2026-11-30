//! Client addresses and rate-limit buckets shared by the HTTP services.
//!
//! **Which address is the client.** `X-Forwarded-For` is written by whoever sends the
//! request, so it is only believed when the TCP peer is one of our own proxies (Caddy, or
//! another container: `TRUSTED_PROXY_CIDRS`, private and loopback ranges by default). The
//! list is then read from the right, skipping our own proxies, and the first address that
//! is not ours is the client. A value the caller made up sits to the left of what Caddy
//! appended and is never reached. A peer that is not a trusted proxy is the client itself.
//!
//! **Who is exempt from per-address limits.** `RATE_LIMIT_EXEMPT_CIDRS` (private and
//! loopback ranges by default). Behind Caddy an internet client is never seen with a
//! private address, so only our own containers (the web server's server-side calls, the
//! load tester, the demo scripts on the host) match. Per-user and per-account limits are
//! never exempt. Set it to `none` to exempt nobody.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use axum::http::HeaderMap;

const PRIVATE_RANGES: &str = "127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1/128,fc00::/7";

/// The client address resolved by the edge middleware, stored as a request extension.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClientIp(pub IpAddr);

/// One CIDR block.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    network: IpAddr,
    prefix: u8,
}

impl Cidr {
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let (address, prefix) = match text.split_once('/') {
            Some((address, prefix)) => (address, Some(prefix.parse::<u8>().ok()?)),
            None => (text, None),
        };
        let network: IpAddr = address.parse().ok()?;
        let max = if network.is_ipv4() { 32 } else { 128 };
        let prefix = prefix.unwrap_or(max);
        (prefix <= max).then_some(Self { network, prefix })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, canonical(ip)) {
            (IpAddr::V4(network), IpAddr::V4(ip)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.prefix))
                    .unwrap_or(0);
                u32::from(network) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(network), IpAddr::V6(ip)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.prefix))
                    .unwrap_or(0);
                u128::from(network) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

/// `::ffff:1.2.3.4` is the IPv4 client `1.2.3.4`.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 => v4,
    }
}

/// A list of CIDR blocks, parsed from a comma-separated setting.
#[derive(Clone, Debug, Default)]
pub struct CidrList(Vec<Cidr>);

impl CidrList {
    /// `none` (or empty) is the empty list. Entries that do not parse are skipped with a
    /// warning, so a typo narrows the list instead of widening it.
    pub fn parse(text: &str) -> Self {
        let text = text.trim();
        if text.is_empty() || text.eq_ignore_ascii_case("none") {
            return Self::default();
        }
        Self(
            text.split(',')
                .filter(|item| !item.trim().is_empty())
                .filter_map(|item| {
                    let parsed = Cidr::parse(item);
                    if parsed.is_none() {
                        tracing::warn!(
                            entry = item.trim(),
                            "ignoring an address range that does not parse"
                        );
                    }
                    parsed
                })
                .collect(),
        )
    }

    pub fn private_ranges() -> Self {
        Self::parse(PRIVATE_RANGES)
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        self.0.iter().any(|cidr| cidr.contains(ip))
    }

    fn from_env(name: &str) -> Self {
        std::env::var(name).map_or_else(|_| Self::private_ranges(), |value| Self::parse(&value))
    }
}

fn trusted_proxies() -> &'static CidrList {
    static LIST: OnceLock<CidrList> = OnceLock::new();
    LIST.get_or_init(|| CidrList::from_env("TRUSTED_PROXY_CIDRS"))
}

fn exempt_list() -> &'static CidrList {
    static LIST: OnceLock<CidrList> = OnceLock::new();
    LIST.get_or_init(|| CidrList::from_env("RATE_LIMIT_EXEMPT_CIDRS"))
}

/// True when per-address limits do not apply to `ip` (see the module notes).
pub fn rate_limit_exempt(ip: IpAddr) -> bool {
    exempt_list().contains(ip)
}

/// The real client address for a request that arrived from `peer`.
pub fn trusted_client_ip(headers: &HeaderMap, peer: IpAddr) -> IpAddr {
    resolve_client(headers, peer, trusted_proxies())
}

fn resolve_client(headers: &HeaderMap, peer: IpAddr, proxies: &CidrList) -> IpAddr {
    let peer = canonical(peer);
    if !proxies.contains(peer) {
        return peer;
    }
    let forwarded: Vec<IpAddr> = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|item| item.trim().parse::<IpAddr>().ok())
        .map(canonical)
        .collect();
    forwarded
        .iter()
        .rev()
        .find(|ip| !proxies.contains(**ip))
        .or_else(|| forwarded.first())
        .copied()
        .unwrap_or(peer)
}

/// The client address after the edge middleware ran: it rewrites `X-Forwarded-For` to the
/// one resolved address, so the first entry is the client.
pub fn client_ip_from_headers(headers: &HeaderMap) -> Option<IpAddr> {
    headers
        .get("x-forwarded-for")?
        .to_str()
        .ok()?
        .split(',')
        .next()?
        .trim()
        .parse()
        .ok()
}

/// In-memory token buckets, one per key: `rate` tokens a second up to `burst`. Per
/// process, so each crm-api copy keeps its own; used where a shared counter would cost a
/// database write per request.
pub struct TokenBuckets {
    rate: f64,
    burst: f64,
    buckets: Mutex<HashMap<String, (f64, Instant)>>,
}

impl TokenBuckets {
    pub fn new(rate_per_second: f64, burst: f64) -> Self {
        Self {
            rate: rate_per_second,
            burst,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Takes one token. `Err(seconds)` says how long until one is free.
    pub fn take(&self, key: &str) -> Result<(), u64> {
        let Ok(mut buckets) = self.buckets.lock() else {
            return Ok(());
        };
        let now = Instant::now();
        if buckets.len() > 100_000 {
            let full_after = self.burst / self.rate;
            buckets.retain(|_, (_, at)| now.duration_since(*at).as_secs_f64() < full_after);
        }
        let (tokens, at) = buckets.entry(key.to_owned()).or_insert((self.burst, now));
        *tokens = (*tokens + now.duration_since(*at).as_secs_f64() * self.rate).min(self.burst);
        *at = now;
        if *tokens >= 1.0 {
            *tokens -= 1.0;
            Ok(())
        } else {
            Err(((1.0 - *tokens) / self.rate).ceil().max(1.0) as u64)
        }
    }
}

/// Placeholder used when a request carries no usable address at all.
pub const UNKNOWN_CLIENT: IpAddr = IpAddr::V6(Ipv6Addr::UNSPECIFIED);

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    fn headers(xff: &str) -> HeaderMap {
        let mut map = HeaderMap::new();
        map.insert("x-forwarded-for", HeaderValue::from_str(xff).unwrap());
        map
    }

    #[test]
    fn cidr_matching() {
        let list = CidrList::private_ranges();
        assert!(list.contains(ip("172.18.0.5")));
        assert!(list.contains(ip("127.0.0.1")));
        assert!(list.contains(ip("::ffff:10.1.2.3")));
        assert!(!list.contains(ip("172.32.0.1")));
        assert!(!list.contains(ip("8.8.8.8")));
        assert!(!list.contains(ip("2001:db8::1")));
        assert!(CidrList::parse("none").0.is_empty());
        assert!(CidrList::parse("1.2.3.0/24").contains(ip("1.2.3.200")));
        assert!(!CidrList::parse("bogus,1.2.3.0/24").contains(ip("1.2.4.1")));
    }

    #[test]
    fn untrusted_peer_is_the_client_whatever_it_claims() {
        let proxies = CidrList::private_ranges();
        let resolved = resolve_client(&headers("9.9.9.9"), ip("203.0.113.7"), &proxies);
        assert_eq!(resolved, ip("203.0.113.7"));
    }

    #[test]
    fn spoofed_entries_left_of_caddy_are_ignored() {
        let proxies = CidrList::private_ranges();
        // The caller sent "1.1.1.1, 10.0.0.9"; Caddy appended the real address.
        let resolved = resolve_client(
            &headers("1.1.1.1, 10.0.0.9, 198.51.100.4"),
            ip("172.18.0.2"),
            &proxies,
        );
        assert_eq!(resolved, ip("198.51.100.4"));
    }

    #[test]
    fn trusted_peer_without_header_is_the_client() {
        let proxies = CidrList::private_ranges();
        assert_eq!(
            resolve_client(&HeaderMap::new(), ip("172.18.0.1"), &proxies),
            ip("172.18.0.1")
        );
        // Only internal hops: the leftmost one started the request.
        assert_eq!(
            resolve_client(&headers("172.18.0.9"), ip("172.18.0.2"), &proxies),
            ip("172.18.0.9")
        );
    }

    #[test]
    fn token_bucket_refuses_past_the_burst() {
        let buckets = TokenBuckets::new(1.0, 3.0);
        assert!((0..3).all(|_| buckets.take("a").is_ok()));
        assert!(buckets.take("a").is_err());
        assert!(buckets.take("b").is_ok());
    }
}
