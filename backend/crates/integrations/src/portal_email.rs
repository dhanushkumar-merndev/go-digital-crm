//! Lead emails from Justdial, CarWale, CarDekho and IndiaMART, read from the
//! dealership's own mailbox. Port of `src/lib/providers/portal-email-parser.ts`: the
//! browser preview runs the TypeScript, the inbox worker runs this, and both must read
//! an email the same way, so every pattern is kept as written there (lookbehind
//! included, hence `fancy-regex`). JS `\d` is ASCII-only, so it is `[0-9]` here.

use std::collections::HashSet;
use std::sync::LazyLock;

use fancy_regex::{Captures, Regex};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::js;

pub const PORTAL_INBOX_PROVIDER_KEYS: [&str; 4] = ["justdial", "carwale", "cardekho", "indiamart"];

/// Canonical lead source per portal (AGENTS 9.2).
pub fn portal_lead_source(provider_key: &str) -> Option<&'static str> {
    match provider_key {
        "justdial" => Some("Justdial"),
        "carwale" => Some("CarWale"),
        "cardekho" => Some("CarDekho"),
        "indiamart" => Some("IndiaMART"),
        _ => None,
    }
}

const REQUIRED_FIELDS: [&str; 2] = ["customer_name", "phone"];

/// One saved rule: the CRM field, its label words, and how the value is taken.
#[derive(Debug, Clone, Deserialize)]
pub struct PortalEmailRule {
    pub field: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default = "rest_of_line")]
    pub capture: String,
}

fn rest_of_line() -> String {
    "REST_OF_LINE".into()
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParseResult {
    /// Field to value, in rule order (the JSON logged as `extracted`).
    pub fields: Map<String, Value>,
    /// Required fields that were not found or did not validate.
    pub missing: Vec<&'static str>,
    pub ok: bool,
}

impl ParseResult {
    pub fn field(&self, name: &str) -> Option<&str> {
        self.fields.get(name).and_then(Value::as_str)
    }
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|error| panic!("portal email pattern {pattern}: {error}"))
}

/// `Regex.exec` that treats a backtracking-limit error as no match.
fn find<'t>(pattern: &Regex, text: &'t str) -> Option<fancy_regex::Match<'t>> {
    pattern.find(text).ok().flatten()
}

fn is_match(pattern: &Regex, text: &str) -> bool {
    pattern.is_match(text).unwrap_or(false)
}

fn replace_all(pattern: &Regex, text: &str, with: &str) -> String {
    pattern.replace_all(text, with).into_owned()
}

static DOMAIN: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"));
static EDGE_DOTS: LazyLock<Regex> = LazyLock::new(|| regex(r"^\.+|\.+$"));
static ANGLE_OR_SPACE: LazyLock<Regex> = LazyLock::new(|| regex(r"[>\s]"));

/// "customer@cardekho.com", "@cardekho.com" and "cardekho.com" all name cardekho.com.
pub fn normalize_sender_domain(value: &str) -> Option<String> {
    let trimmed = value.trim().to_lowercase();
    let domain = match trimmed.rfind('@') {
        Some(at) => &trimmed[at + 1..],
        None => trimmed.as_str(),
    };
    let domain = replace_all(&ANGLE_OR_SPACE, &replace_all(&EDGE_DOTS, domain, ""), "");
    let length = js::length(&domain);
    ((3..=253).contains(&length) && is_match(&DOMAIN, &domain)).then_some(domain)
}

/// The domain of an email address, lower-cased.
pub fn sender_domain_of(address: &str) -> Option<String> {
    let at = address.rfind('@').filter(|at| *at >= 1)?;
    normalize_sender_domain(&address[at + 1..])
}

/// The sender is a configured domain or one of its subdomains, never a lookalike.
pub fn sender_matches(from_address: &str, domains: &[String]) -> bool {
    let Some(domain) = sender_domain_of(from_address) else {
        return false;
    };
    domains
        .iter()
        .any(|allowed| domain == *allowed || domain.ends_with(&format!(".{allowed}")))
}

static ENTITY: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)&(#x[0-9a-f]+|#[0-9]+|[a-z]+|#39);"));

fn decode_entities(value: &str) -> String {
    ENTITY
        .replace_all(value, |captures: &Captures| {
            let whole = captures.get(0).map_or("", |m| m.as_str());
            let lower = captures.get(1).map_or("", |m| m.as_str()).to_lowercase();
            let code_point = |digits: &str, radix: u32| {
                u32::from_str_radix(digits, radix)
                    .ok()
                    .filter(|code| *code > 0)
                    .and_then(char::from_u32)
                    .map_or_else(|| whole.to_owned(), String::from)
            };
            if let Some(hex) = lower.strip_prefix("#x") {
                return code_point(hex, 16);
            }
            if lower != "#39"
                && let Some(decimal) = lower.strip_prefix('#')
            {
                return code_point(decimal, 10);
            }
            match lower.as_str() {
                "nbsp" => " ".into(),
                "amp" => "&".into(),
                "lt" => "<".into(),
                "gt" => ">".into(),
                "quot" => "\"".into(),
                "apos" | "#39" => "'".into(),
                _ => whole.to_owned(),
            }
        })
        .into_owned()
}

static HIDDEN_OPEN: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)<(head|style|script|title)\b"));
static COMMENT: LazyLock<Regex> = LazyLock::new(|| regex(r"<!--[\s\S]*?-->"));
static CONTACT_LINK: LazyLock<Regex> = LazyLock::new(|| {
    regex(r#"(?i)<a\b[^>]*\bhref\s*=\s*["']\s*(?:tel|mailto):([^"'?]+)[^"']*["'][^>]*>"#)
});
static LINE_BREAK: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)<br\s*/?>"));
static BLOCK_END: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?i)</(p|div|tr|li|h[1-6]|table|section|header|footer|blockquote)\s*>")
});
static CELL_END: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)</(td|th)\s*>"));
static ANY_TAG: LazyLock<Regex> = LazyLock::new(|| regex(r"<[^>]+>"));

/// `<(head|style|script|title)\b[\s\S]*?<\/\1\s*>` with a case-insensitive back
/// reference, as one leftmost pass.
fn strip_hidden_blocks(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut position = 0;
    while let Ok(Some(open)) = HIDDEN_OPEN.captures_from_pos(html, position) {
        let (Some(whole), Some(name)) = (open.get(0), open.get(1)) else {
            break;
        };
        let close = regex(&format!(r"(?i)</{}\s*>", name.as_str()));
        match find(&close, &html[whole.end()..]) {
            Some(end) => {
                out.push_str(&html[position..whole.start()]);
                out.push(' ');
                position = whole.end() + end.end();
            }
            None => {
                // No closing tag: this start matches nothing; keep scanning after it.
                let next = whole.start() + 1;
                out.push_str(&html[position..next]);
                position = next;
            }
        }
    }
    out.push_str(&html[position..]);
    out
}

/// HTML tables become " | "-separated cells on lines, the shape a table has when
/// copied out of Gmail, so a pasted preview and a fetched email read identically.
pub fn portal_email_html_to_text(html: &str) -> String {
    let text = strip_hidden_blocks(html);
    let text = replace_all(&COMMENT, &text, " ");
    let text = CONTACT_LINK
        .replace_all(&text, |captures: &Captures| {
            format!(" {} ", captures.get(1).map_or("", |m| m.as_str()))
        })
        .into_owned();
    let text = replace_all(&LINE_BREAK, &text, "\n");
    let text = replace_all(&BLOCK_END, &text, "\n");
    let text = replace_all(&CELL_END, &text, " | ");
    let text = replace_all(&ANY_TAG, &text, " ");
    decode_entities(&text)
}

static TABS: LazyLock<Regex> = LazyLock::new(|| regex(r"\t+"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| regex("[ \u{00A0}\u{200B}]+"));
static PIPES: LazyLock<Regex> = LazyLock::new(|| regex(r"(\s*\|\s*)+"));
static EDGE_PIPES: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*\|\s*|\s*\|\s*$"));

/// `String.prototype.trim`, which also removes U+FEFF.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
}

fn text_lines(text: &str) -> Vec<String> {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(|line| {
            let line = replace_all(&TABS, line, " | ");
            let line = replace_all(&SPACES, &line, " ");
            let line = replace_all(&PIPES, &line, " | ");
            let line = replace_all(&EDGE_PIPES, &line, "");
            js_trim(&line).to_owned()
        })
        .filter(|line| !line.is_empty())
        .collect()
}

fn escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        if ".*+?^${}()|[]\\".contains(character) {
            out.push('\\');
        }
        out.push(character);
    }
    out
}

fn keyword_words(keyword: &str) -> String {
    keyword
        .split_whitespace()
        .map(escape)
        .collect::<Vec<_>>()
        .join(r"\s+")
}

static SEPARATORS: LazyLock<Regex> = LazyLock::new(|| regex(r"^[\s:：\-–—=|>.]+"));

// A label ends at a separator or the end of the line. A dash separates only when a
// space follows, and a full stop only before another separator.
const LABEL_END: &str = r"(?=\s*(?:[:：=|>]|[\-–—](?=\s)|\.(?=\s*(?:[:：=|>\-–—]|$))|$))";

fn keyword_pattern(keyword: &str, anchored: bool) -> Option<Regex> {
    let words = keyword_words(keyword);
    let pattern = if anchored {
        format!(r"(?i)^[\s*•·\-|>]*{words}{LABEL_END}")
    } else {
        format!(r"(?i)(?<![\p{{L}}\p{{N}}]){words}{LABEL_END}")
    };
    Regex::new(&pattern).ok()
}

/// A label preceded by one of these roles ("Dealer mobile:") never fills a customer field.
static NON_CUSTOMER_ROLE: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)(?<![\p{L}\p{N}])(dealer|dealership|support|help\s*desk|helpdesk|platform|portal|recipient|account\s+manager|agent|executive|consultant|showroom|signature|not\s+(?:the\s+)?customer)(?![\p{L}\p{N}])",
    )
});

struct KeywordHit {
    line_index: usize,
    remainder: String,
    anchored: bool,
}

fn find_keyword(lines: &[String], keywords: &[String]) -> Option<KeywordHit> {
    for anchored in [true, false] {
        for keyword in keywords {
            if keyword.trim().is_empty() {
                continue;
            }
            let Some(pattern) = keyword_pattern(keyword, anchored) else {
                continue;
            };
            for (line_index, line) in lines.iter().enumerate() {
                let Some(found) = find(&pattern, line) else {
                    continue;
                };
                if !anchored && is_match(&NON_CUSTOMER_ROLE, &line[..found.start()]) {
                    continue;
                }
                return Some(KeywordHit {
                    line_index,
                    remainder: line[found.end()..].to_owned(),
                    anchored,
                });
            }
        }
    }
    None
}

static CELL_BOUNDARY: LazyLock<Regex> = LazyLock::new(|| regex(r"\s\|\s"));

/// "Name: Ravi Kumar  Mobile: 98..." on one line stops before the next label; a table
/// cell boundary also ends a value.
fn cut_at_next_label(value: &str, other_keywords: &[&String]) -> String {
    let mut end = find(&CELL_BOUNDARY, value).map_or(value.len(), |m| m.start());
    for keyword in other_keywords {
        if keyword.trim().is_empty() {
            continue;
        }
        let pattern = format!(
            r"(?i)(?<![\p{{L}}\p{{N}}]){}\s*[:：=]",
            keyword_words(keyword)
        );
        if let Some(found) = Regex::new(&pattern).ok().and_then(|p| find(&p, value))
            && found.start() > 0
            && found.start() < end
        {
            end = found.start();
        }
    }
    js_trim(&value[..end]).to_owned()
}

static LABEL_ENDS_LINE: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*[:：]\s*$"));

fn capture(
    lines: &[String],
    hit: &KeywordHit,
    mode: &str,
    other_keywords: &[&String],
) -> Option<String> {
    let same_line = cut_at_next_label(&SEPARATORS.replace(&hit.remainder, ""), other_keywords);
    let next_line = lines
        .get(hit.line_index + 1)
        .map(|line| cut_at_next_label(&SEPARATORS.replace(line, ""), other_keywords))
        .unwrap_or_default();
    if mode == "NEXT_LINE" {
        return (!next_line.is_empty()).then_some(next_line);
    }
    let label_ends_line = is_match(&LABEL_ENDS_LINE, &hit.remainder);
    let value = if !same_line.is_empty() {
        same_line
    } else if hit.anchored || label_ends_line {
        next_line
    } else {
        String::new()
    };
    if value.is_empty() {
        return None;
    }
    if mode == "NEXT_WORD" {
        return value.split_whitespace().next().map(str::to_owned);
    }
    Some(value)
}

static PHONE_CANDIDATE: LazyLock<Regex> = LazyLock::new(|| regex(r"\+?[0-9][0-9\s().-]{8,}[0-9]"));

/// Indian mobile normalisation shared with the portal webhook adapters.
pub fn normalize_portal_phone(value: &str) -> Option<String> {
    let candidate = find(&PHONE_CANDIDATE, value)?.as_str();
    let has_plus = js_trim(candidate).starts_with('+');
    let digits: String = candidate.chars().filter(char::is_ascii_digit).collect();
    if has_plus {
        return (10..=15)
            .contains(&digits.len())
            .then(|| format!("+{digits}"));
    }
    let stripped = digits.trim_start_matches('0');
    match stripped.len() {
        10 => Some(format!("+91{stripped}")),
        12 if stripped.starts_with("91") => Some(format!("+{stripped}")),
        11..=15 => Some(format!("+{stripped}")),
        _ => None,
    }
}

static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"(?i)[^\s@<>()\[\]:;,|"']+@[^\s@<>()\[\]:;,|"']+\.[a-z]{2,63}"#));

fn field_max_length(field: &str) -> Option<usize> {
    Some(match field {
        "customer_name" => 120,
        "phone" => 20,
        "email" => 254,
        "location" => 200,
        "interested_model" | "campaign" => 160,
        "message" => 1000,
        _ => return None,
    })
}

/// "Not supplied", "N/A", "Hidden until unlocked": a label with no usable value.
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)^(?:not\s+(?:supplied|provided|available|shared|disclosed|given)|n/?a|nil|none|null|unknown|-+|(?:hidden|withheld|masked|locked)\b.*)$",
    )
});
static MESSAGE_TAIL: LazyLock<Regex> = LazyLock::new(|| regex(r"[\s,;:|-]+$"));
static VALUE_TAIL: LazyLock<Regex> = LazyLock::new(|| regex(r"[\s,;:.|-]+$"));

/// `String.prototype.slice(0, maximum)` in UTF-16 units.
fn utf16_prefix(value: &str, maximum: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for character in value.chars() {
        units += character.len_utf16();
        if units > maximum {
            break;
        }
        out.push(character);
    }
    out
}

fn clean_field(field: &str, raw: &str) -> Option<String> {
    if is_match(&PLACEHOLDER, js_trim(raw)) {
        return None;
    }
    if field == "phone" {
        return normalize_portal_phone(raw);
    }
    if field == "email" {
        return find(&EMAIL, raw).map(|m| m.as_str().to_lowercase());
    }
    let tail = if field == "message" {
        &MESSAGE_TAIL
    } else {
        &VALUE_TAIL
    };
    let value = js_trim(&tail.replace(raw, "")).to_owned();
    if value.is_empty() {
        return None;
    }
    Some(match field_max_length(field) {
        Some(maximum) => utf16_prefix(&value, maximum),
        None => value,
    })
}

pub fn parse_portal_email(text: &str, rules: &[PortalEmailRule]) -> ParseResult {
    parse_lines(&text_lines(text), rules)
}

/// A line that only divides records: "-----", "*** Next enquiry ***".
static RECORD_DIVIDER: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?i)^[\s\-=_*~|:#.]*(?:next\s+(?:lead|enquiry|inquiry|requirement)[\s\-=_*~|:#.]*)?$")
});

/// Every lead in the email. A digest names several customers, each under the
/// customer-name label, and each name starts its own record; one name, or the same
/// name repeated, is one lead.
pub fn parse_portal_email_leads(text: &str, rules: &[PortalEmailRule]) -> Vec<ParseResult> {
    let lines = text_lines(text);
    let patterns: Vec<Regex> = rules
        .iter()
        .find(|rule| rule.field == "customer_name")
        .map(|rule| {
            rule.keywords
                .iter()
                .filter(|keyword| !keyword.trim().is_empty())
                .filter_map(|keyword| keyword_pattern(keyword, true))
                .collect()
        })
        .unwrap_or_default();
    let mut starts = Vec::new();
    let mut names = HashSet::new();
    for (index, line) in lines.iter().enumerate() {
        let Some(found) = patterns.iter().find_map(|pattern| find(pattern, line)) else {
            continue;
        };
        let rest = SEPARATORS.replace(&line[found.end()..], "").into_owned();
        let Some(value) = clean_field("customer_name", &rest) else {
            continue;
        };
        starts.push(index);
        names.insert(value.to_lowercase());
    }
    if starts.len() < 2 || names.len() < 2 {
        return vec![parse_lines(&lines, rules)];
    }
    let ends: Vec<usize> = starts
        .iter()
        .enumerate()
        .map(|(position, start)| {
            let next = starts.get(position + 1).copied().unwrap_or(lines.len());
            (start + 1..next)
                .rev()
                .find(|index| is_match(&RECORD_DIVIDER, &lines[*index]))
                .unwrap_or(next)
        })
        .collect();
    starts
        .iter()
        .enumerate()
        .map(|(position, start)| {
            let from = if position == 0 {
                0
            } else {
                (*start).min(ends[position - 1] + 1)
            };
            parse_lines(&lines[from..ends[position]], rules)
        })
        .collect()
}

fn parse_lines(lines: &[String], rules: &[PortalEmailRule]) -> ParseResult {
    let all_keywords: Vec<&String> = rules.iter().flat_map(|rule| &rule.keywords).collect();
    let mut fields = Map::new();
    for rule in rules {
        if fields.contains_key(&rule.field) {
            continue;
        }
        let Some(hit) = find_keyword(lines, &rule.keywords) else {
            continue;
        };
        let other_keywords: Vec<&String> = all_keywords
            .iter()
            .copied()
            .filter(|keyword| !rule.keywords.contains(keyword))
            .collect();
        if let Some(value) = capture(lines, &hit, &rule.capture, &other_keywords)
            .and_then(|raw| clean_field(&rule.field, &raw))
        {
            fields.insert(rule.field.clone(), Value::String(value));
        }
    }
    let missing: Vec<&'static str> = REQUIRED_FIELDS
        .into_iter()
        .filter(|field| !fields.contains_key(*field))
        .collect();
    ParseResult {
        ok: missing.is_empty(),
        fields,
        missing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule(field: &str, keywords: &[&str], capture: &str) -> PortalEmailRule {
        PortalEmailRule {
            field: field.into(),
            keywords: keywords.iter().map(|k| (*k).to_owned()).collect(),
            capture: capture.into(),
        }
    }

    fn car_rules() -> Vec<PortalEmailRule> {
        vec![
            rule(
                "customer_name",
                &["Customer Name", "Buyer Name", "Name", "Customer", "Buyer"],
                "REST_OF_LINE",
            ),
            rule(
                "phone",
                &[
                    "Customer Mobile",
                    "Buyer Mobile",
                    "Mobile Number",
                    "Mobile No",
                    "Mobile / Cell",
                    "Mobile",
                    "Phone Number",
                    "Phone",
                    "Contact Number",
                    "Contact No",
                ],
                "REST_OF_LINE",
            ),
            rule(
                "email",
                &[
                    "Contact Email",
                    "Email Address",
                    "Email ID",
                    "Email",
                    "E-mail",
                ],
                "REST_OF_LINE",
            ),
            rule("location", &["City", "Location"], "REST_OF_LINE"),
            rule(
                "interested_model",
                &["Car Name", "Interested In", "Model", "Car"],
                "REST_OF_LINE",
            ),
            rule(
                "message",
                &[
                    "Customer Comments",
                    "Buyer Message",
                    "Comments",
                    "Message",
                    "Request",
                ],
                "REST_OF_LINE",
            ),
        ]
    }

    fn justdial_rules() -> Vec<PortalEmailRule> {
        vec![
            rule(
                "customer_name",
                &["Caller Name", "Customer Name", "Name", "Customer", "Caller"],
                "REST_OF_LINE",
            ),
            rule(
                "phone",
                &[
                    "Caller Number",
                    "Mobile No",
                    "Mobile Number",
                    "Mobile / Cell",
                    "Mobile",
                    "Phone",
                    "Contact No",
                    "Contact Number",
                ],
                "REST_OF_LINE",
            ),
            rule(
                "email",
                &[
                    "Contact Email",
                    "Email Address",
                    "Email ID",
                    "Email",
                    "E-mail",
                ],
                "REST_OF_LINE",
            ),
        ]
    }

    fn indiamart_rules() -> Vec<PortalEmailRule> {
        vec![
            rule(
                "customer_name",
                &["Buyer Name", "Contact Person", "Name", "Buyer", "Caller"],
                "REST_OF_LINE",
            ),
            rule(
                "phone",
                &[
                    "Buyer Mobile",
                    "Caller Number",
                    "Mobile Number",
                    "Mobile / Cell",
                    "Mobile",
                    "Phone",
                    "Contact Number",
                ],
                "REST_OF_LINE",
            ),
            rule(
                "email",
                &[
                    "Contact Email",
                    "Email Address",
                    "Email ID",
                    "Email",
                    "E-mail",
                ],
                "REST_OF_LINE",
            ),
            rule("location", &["City", "Location", "Address"], "REST_OF_LINE"),
            rule(
                "interested_model",
                &["Looking for", "Product", "Requirement", "Subject"],
                "REST_OF_LINE",
            ),
            rule(
                "message",
                &[
                    "Buyer Message",
                    "Requirement Details",
                    "Description",
                    "Message",
                    "Request",
                ],
                "REST_OF_LINE",
            ),
        ]
    }

    fn basic_rules() -> Vec<PortalEmailRule> {
        vec![
            rule("customer_name", &["Customer Name", "Name"], "REST_OF_LINE"),
            rule("phone", &["Mobile"], "REST_OF_LINE"),
            rule("email", &["Email"], "NEXT_WORD"),
            rule("interested_model", &["Car Name", "Model"], "REST_OF_LINE"),
            rule("location", &["City"], "NEXT_LINE"),
        ]
    }

    fn fields(result: &ParseResult) -> Value {
        Value::Object(result.fields.clone())
    }

    #[test]
    fn sender_domains() {
        assert_eq!(
            normalize_sender_domain("customer@cardekho.com").as_deref(),
            Some("cardekho.com")
        );
        assert_eq!(
            normalize_sender_domain(" @CarDekho.com ").as_deref(),
            Some("cardekho.com")
        );
        assert_eq!(normalize_sender_domain("not a domain"), None);
        assert_eq!(normalize_sender_domain("localhost"), None);
        let domains = vec!["cardekho.com".to_owned()];
        assert!(sender_matches("customer@cardekho.com", &domains));
        assert!(sender_matches("noreply@leads.cardekho.com", &domains));
        assert!(!sender_matches("x@notcardekho.com", &domains));
        assert!(!sender_matches("x@cardekho.com.evil.io", &domains));
        assert!(!sender_matches("no-at-sign", &domains));
    }

    #[test]
    fn phones() {
        assert_eq!(
            normalize_portal_phone("98765 43210").as_deref(),
            Some("+919876543210")
        );
        assert_eq!(
            normalize_portal_phone("09876543210").as_deref(),
            Some("+919876543210")
        );
        assert_eq!(
            normalize_portal_phone("+91-98765-43210").as_deref(),
            Some("+919876543210")
        );
        assert_eq!(
            normalize_portal_phone("919876543210").as_deref(),
            Some("+919876543210")
        );
        assert_eq!(normalize_portal_phone("Call 12345"), None);
    }

    #[test]
    fn capture_modes() {
        let result = parse_portal_email(
            "You have a new lead!\nCustomer Name: Ravi Kumar\nMobile: 98765 43210\nEmail: ravi@example.com (verified)\nCar Name - Honda Elevate ZX\nCity\nBengaluru",
            &basic_rules(),
        );
        assert!(result.ok);
        assert_eq!(
            fields(&result),
            json!({
                "customer_name": "Ravi Kumar",
                "phone": "+919876543210",
                "email": "ravi@example.com",
                "interested_model": "Honda Elevate ZX",
                "location": "Bengaluru",
            })
        );
    }

    #[test]
    fn labels_and_lines() {
        let rules = basic_rules();
        let r = parse_portal_email(
            "Please call the customer by name soon.\nName: Sneha\nMobile: 9876543210",
            &rules,
        );
        assert_eq!(r.field("customer_name"), Some("Sneha"));
        let r = parse_portal_email("Car Name: Nexon\nName: Priya\nMobile: 9876543210", &rules);
        assert_eq!(
            (r.field("customer_name"), r.field("interested_model")),
            (Some("Priya"), Some("Nexon"))
        );
        let r = parse_portal_email("Name: Arun Das Mobile: 9876543210 Email: a@b.in", &rules);
        assert_eq!(
            (r.field("customer_name"), r.field("phone"), r.field("email")),
            (Some("Arun Das"), Some("+919876543210"), Some("a@b.in"))
        );
        let html = "<html><head><style>td{color:red}</style></head><body><table><tr><td>Customer Name</td><td>Ravi &amp; Sons</td></tr><tr><td>Mobile</td><td>+91 98765 43210</td></tr></table></body></html>";
        let from_html = parse_portal_email(&portal_email_html_to_text(html), &rules);
        let from_copy = parse_portal_email(
            "Customer Name\tRavi & Sons\nMobile\t+91 98765 43210",
            &rules,
        );
        assert_eq!(
            fields(&from_html),
            json!({ "customer_name": "Ravi & Sons", "phone": "+919876543210" })
        );
        assert_eq!(from_copy.fields, from_html.fields);
        let r = parse_portal_email("Customer Name\nMeera\nMobile\n9876543210", &rules);
        assert_eq!(
            (r.field("customer_name"), r.field("phone")),
            (Some("Meera"), Some("+919876543210"))
        );
        let r = parse_portal_email("Customer Name: Ravi\nMobile: call me", &rules);
        assert!(!r.ok);
        assert_eq!(r.missing, vec!["phone"]);
    }

    #[test]
    fn every_preset_reads_a_typical_email() {
        let email = "Dear Dealer, a buyer enquired.\nCustomer Name: Kiran\nBuyer Name: Kiran\nCaller Name: Kiran\nMobile Number: 9876543210\nEmail ID: kiran@example.com";
        for rules in [justdial_rules(), car_rules(), indiamart_rules()] {
            let r = parse_portal_email(email, &rules);
            assert!(r.ok);
            assert_eq!(
                (r.field("customer_name"), r.field("phone"), r.field("email")),
                (
                    Some("Kiran"),
                    Some("+919876543210"),
                    Some("kiran@example.com")
                )
            );
        }
    }

    #[test]
    fn roles_and_placeholders() {
        let rules = car_rules();
        let r = parse_portal_email("Customer: Asha Rao\nMobile: +91 90000 00101", &rules);
        assert_eq!(
            (r.field("customer_name"), r.field("phone")),
            (Some("Asha Rao"), Some("+919000000101"))
        );
        let r = parse_portal_email(
            "Caller: Bala\nCaller number: +91 90000 00102",
            &justdial_rules(),
        );
        assert_eq!(
            (r.field("customer_name"), r.field("phone")),
            (Some("Bala"), Some("+919000000102"))
        );
        let r = parse_portal_email(
            "Billed to Demo Customer. Total Rs 5,000.\nThis is a customer-facing acknowledgement.\nContact account manager Ravi at +91 90000 00181.",
            &rules,
        );
        assert!(r.fields.is_empty());
        let r = parse_portal_email(
            "Customer: Yash\nSeller mobile: +91 90000 00163\nDealer mobile: +91 90000 00188\nPlatform support: +91 90000 00199, support@portal.example",
            &rules,
        );
        assert_eq!(
            (r.field("customer_name"), r.field("phone")),
            (Some("Yash"), Some("+919000000163"))
        );
        let r = parse_portal_email("Customer: Yash\nDealer mobile: +91 90000 00188", &rules);
        assert!(!r.ok);
        assert_eq!(r.field("phone"), None);
        let r = parse_portal_email(
            "Customer name: Not supplied\nMobile: +91 98XXX XX103\nEmail: Not provided",
            &rules,
        );
        assert!(r.fields.is_empty());
        assert_eq!(r.missing, vec!["customer_name", "phone"]);
        let r = parse_portal_email(
            "---------- Forwarded message ---------\nFrom: Notifications <n@portal.example>\nCustomer: Asha\nMobile: 9000000101",
            &rules,
        );
        assert_eq!(r.field("message"), None);
        assert!(r.ok);
        let r = parse_portal_email(
            "Customer: Asha.\nMobile: 9000000101\nRequest: Please send the on-road price.",
            &rules,
        );
        assert_eq!(
            (r.field("customer_name"), r.field("message")),
            (Some("Asha"), Some("Please send the on-road price."))
        );
        let html = r#"<p>Customer: Uma</p><p>Mobile: <a href="tel:+919000000161">Call customer</a></p><p>Contact email: <a href="mailto:uma@example.com">Email customer</a></p>"#;
        let r = parse_portal_email(&portal_email_html_to_text(html), &rules);
        assert_eq!(
            (r.field("customer_name"), r.field("phone"), r.field("email")),
            (Some("Uma"), Some("+919000000161"), Some("uma@example.com"))
        );
    }

    #[test]
    fn test_mailbox_samples() {
        let r = parse_portal_email(
            "BUYER DETAILS\nName: Meera Demo\nMobile number: +91 90000 00404\nBuyer message:\nIs this car still available?\nSeller / dealership: Demo Auto Gallery\nSeller mobile: +91 90000 00777",
            &car_rules(),
        );
        assert_eq!(
            (
                r.field("customer_name"),
                r.field("phone"),
                r.field("message")
            ),
            (
                Some("Meera Demo"),
                Some("+919000000404"),
                Some("Is this car still available?")
            )
        );
        let r = parse_portal_email(
            "Contact person: Kavya Demo\nMobile / Cell: +91-90000-00202\nE-mail: kavya@example.com\nProduct: Printed Corrugated Boxes\nBuyer message:\nPlease quote for 500 boxes.",
            &indiamart_rules(),
        );
        assert!(r.ok);
        assert_eq!(
            fields(&r),
            json!({
                "customer_name": "Kavya Demo",
                "phone": "+919000000202",
                "email": "kavya@example.com",
                "interested_model": "Printed Corrugated Boxes",
                "message": "Please quote for 500 boxes.",
            })
        );
    }

    #[test]
    fn digests() {
        let rules = car_rules();
        let records = parse_portal_email_leads(
            "Subject: CarDekho dealer enquiry digest\nCustomer: Gita\nContact email: gita@example.com\nModel: Punch\n---: Next enquiry\nReference: CD-2\nCustomer: Hari\nMobile: +91 90000 00108\nModel: i20",
            &rules,
        );
        assert_eq!(records.len(), 2);
        assert!(!records[0].ok);
        assert_eq!(
            (
                records[0].field("customer_name"),
                records[0].field("email"),
                records[0].field("interested_model"),
                records[0].field("phone")
            ),
            (Some("Gita"), Some("gita@example.com"), Some("Punch"), None)
        );
        assert!(records[1].ok);
        assert_eq!(
            (
                records[1].field("customer_name"),
                records[1].field("phone"),
                records[1].field("interested_model")
            ),
            (Some("Hari"), Some("+919000000108"), Some("i20"))
        );
        let records = parse_portal_email_leads(
            "Customer Name: Ravi Kumar\nMobile: 9876543210\nSummary\nCustomer Name: Ravi Kumar\nCity: Pune",
            &rules,
        );
        assert_eq!(records.len(), 1);
        assert_eq!(
            (
                records[0].field("customer_name"),
                records[0].field("phone"),
                records[0].field("location")
            ),
            (Some("Ravi Kumar"), Some("+919876543210"), Some("Pune"))
        );
    }

    #[test]
    fn entities_and_hidden_blocks() {
        assert_eq!(
            decode_entities("a&nbsp;b&#65;&#x42;&#39;&bogus;"),
            "a bAB'&bogus;"
        );
        assert_eq!(
            strip_hidden_blocks("x<TITLE>t</title>y<style>"),
            "x y<style>"
        );
    }
}
