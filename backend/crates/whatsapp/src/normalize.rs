//! Which WhatsApp messages reach the CRM, ported from `services/whatsapp-gateway/src/messages.ts`.
//!
//! One-to-one chats with a phone number only, text only, and nothing older than the link
//! (live) or 30 days (history). View-once, disappearing and protocol messages are dropped
//! so their content is never kept. A LID is an opaque identity, never a phone number: the
//! caller resolves it only through the provider's own alternate address or the socket's
//! stored LID mapping.

use serde::Serialize;
use whatsapp_rust::Jid;
use whatsapp_rust::waproto::whatsapp as wa;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Inbound {
    pub phone: String,
    pub provider_message_id: String,
    pub from_me: bool,
    pub sent_at: String,
    pub message_type: &'static str,
    pub body: String,
    pub is_history: bool,
}

fn valid_phone(user: &str) -> bool {
    (7..=15).contains(&user.len()) && user.bytes().all(|b| b.is_ascii_digit())
}

/// The phone number of a `<digits>@s.whatsapp.net` address (device part dropped).
pub fn phone_of(jid: &Jid) -> Option<String> {
    let user = jid.user_base();
    (jid.is_pn() && valid_phone(user)).then(|| user.to_owned())
}

/// `<digits>` from a phone-number user part, for a LID mapping's `phone_number`.
pub fn phone_from_user(user: &str) -> Option<String> {
    let user = user.split(':').next().unwrap_or_default();
    valid_phone(user).then(|| user.to_owned())
}

pub struct Candidate<'a> {
    /// Already resolved: `None` when the chat had no phone number.
    pub phone: Option<String>,
    pub id: &'a str,
    pub from_me: bool,
    pub sent_at_ms: i64,
    pub content: Option<&'a wa::Message>,
}

pub fn normalize(
    c: Candidate<'_>,
    linked_at_ms: i64,
    history: bool,
    now_ms: i64,
) -> Option<Inbound> {
    let phone = c.phone?;
    let floor = if history {
        now_ms - 30 * 86_400_000
    } else {
        linked_at_ms
    };
    if c.sent_at_ms < floor || c.sent_at_ms > now_ms + 60_000 || c.id.is_empty() {
        return None;
    }
    let content = c.content?;
    if content.view_once_message.is_set()
        || content.view_once_message_v2.is_set()
        || content.ephemeral_message.is_set()
        || content.protocol_message.is_set()
    {
        return None;
    }
    let body = content.conversation.as_deref().or_else(|| {
        content
            .extended_text_message
            .as_option()
            .and_then(|m| m.text.as_deref())
    })?;
    if body.trim().is_empty() {
        return None;
    }
    let sent_at = chrono::DateTime::from_timestamp_millis(c.sent_at_ms)?
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    Some(Inbound {
        phone,
        provider_message_id: c.id.to_owned(),
        from_me: c.from_me,
        sent_at,
        message_type: "text",
        body: body.chars().take(65_535).collect(),
        is_history: history,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use whatsapp_rust::waproto::buffa::MessageField;

    const NOW: i64 = 1_763_000_000_000;

    fn text(body: &str) -> wa::Message {
        wa::Message {
            conversation: Some(body.to_owned()),
            ..Default::default()
        }
    }

    fn candidate<'a>(content: &'a wa::Message, sent_at_ms: i64) -> Candidate<'a> {
        Candidate {
            phone: Some("919876543210".into()),
            id: "ABC",
            from_me: false,
            sent_at_ms,
            content: Some(content),
        }
    }

    #[test]
    fn keeps_text_after_the_link() {
        let msg = text("hello");
        let out = normalize(candidate(&msg, NOW - 1000), NOW - 5000, false, NOW)
            .unwrap_or_else(|| panic!("dropped"));
        assert_eq!(out.body, "hello");
        assert_eq!(out.sent_at, "2025-11-13T02:13:19.000Z");
        assert!(!out.is_history);
    }

    #[test]
    fn drops_old_future_blank_and_hidden_messages() {
        let msg = text("hi");
        assert!(normalize(candidate(&msg, NOW - 6000), NOW - 5000, false, NOW).is_none());
        assert!(normalize(candidate(&msg, NOW + 61_000), 0, false, NOW).is_none());
        // History may go back 30 days, not 31.
        assert!(normalize(candidate(&msg, NOW - 29 * 86_400_000), NOW, true, NOW).is_some());
        assert!(normalize(candidate(&msg, NOW - 31 * 86_400_000), NOW, true, NOW).is_none());
        let blank = text("   ");
        assert!(normalize(candidate(&blank, NOW), 0, false, NOW).is_none());
        let hidden = wa::Message {
            conversation: Some("secret".into()),
            view_once_message: MessageField::some(Default::default()),
            ..Default::default()
        };
        assert!(normalize(candidate(&hidden, NOW), 0, false, NOW).is_none());
        let mut no_phone = candidate(&msg, NOW);
        no_phone.phone = None;
        assert!(normalize(no_phone, 0, false, NOW).is_none());
    }

    #[test]
    fn extended_text_and_phone_rules() {
        let msg = wa::Message {
            extended_text_message: MessageField::some(wa::message::ExtendedTextMessage {
                text: Some("linked".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            normalize(candidate(&msg, NOW), 0, false, NOW).map(|m| m.body),
            Some("linked".into())
        );
        assert_eq!(
            phone_of(&Jid::pn("919876543210")),
            Some("919876543210".into())
        );
        assert_eq!(phone_of(&Jid::pn("123")), None);
        assert_eq!(phone_of(&Jid::lid("100000012345678")), None);
        assert_eq!(
            phone_from_user("919876543210:3"),
            Some("919876543210".into())
        );
    }
}
