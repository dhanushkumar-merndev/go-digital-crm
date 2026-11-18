//! Phoenix channel frames as realtime-js speaks them.
//!
//! vsn 2.0.0 (realtime-js >= 2.9): `[join_ref, ref, topic, event, payload]` text frames.
//! vsn 1.0.0: `{"join_ref","ref","topic","event","payload"}` objects. Server broadcasts go
//! out as text frames in either format; the binary user-broadcast encoding is only needed
//! for client-sent broadcasts, which the CRM does not use.

use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Vsn {
    V1,
    V2,
}

impl Vsn {
    pub fn from_query(value: Option<&str>) -> Self {
        match value {
            Some("2.0.0") => Self::V2,
            _ => Self::V1,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub join_ref: Option<String>,
    pub reference: Option<String>,
    pub topic: String,
    pub event: String,
    pub payload: Value,
}

fn ref_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

impl Frame {
    pub fn decode(text: &str, vsn: Vsn) -> Option<Self> {
        let value: Value = serde_json::from_str(text).ok()?;
        match (vsn, value) {
            (Vsn::V2, Value::Array(items)) if items.len() == 5 => Some(Self {
                join_ref: ref_text(items.first()),
                reference: ref_text(items.get(1)),
                topic: items.get(2)?.as_str()?.to_owned(),
                event: items.get(3)?.as_str()?.to_owned(),
                payload: items.get(4).cloned().unwrap_or(Value::Null),
            }),
            (_, Value::Object(map)) => Some(Self {
                join_ref: ref_text(map.get("join_ref")),
                reference: ref_text(map.get("ref")),
                topic: map.get("topic")?.as_str()?.to_owned(),
                event: map.get("event")?.as_str()?.to_owned(),
                payload: map.get("payload").cloned().unwrap_or(Value::Null),
            }),
            _ => None,
        }
    }

    pub fn encode(&self, vsn: Vsn) -> String {
        match vsn {
            Vsn::V2 => json!([
                self.join_ref,
                self.reference,
                self.topic,
                self.event,
                self.payload
            ])
            .to_string(),
            Vsn::V1 => json!({
                "join_ref": self.join_ref,
                "ref": self.reference,
                "topic": self.topic,
                "event": self.event,
                "payload": self.payload,
            })
            .to_string(),
        }
    }

    pub fn reply(&self, ok: bool, response: Value) -> Self {
        Self {
            join_ref: self.join_ref.clone(),
            reference: self.reference.clone(),
            topic: self.topic.clone(),
            event: "phx_reply".into(),
            payload: json!({ "status": if ok { "ok" } else { "error" }, "response": response }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_both_versions() {
        let v2 =
            r#"["1","2","realtime:organization:x:leads","phx_join",{"config":{"private":true}}]"#;
        let frame = Frame::decode(v2, Vsn::V2).unwrap();
        assert_eq!(frame.topic, "realtime:organization:x:leads");
        assert_eq!(frame.join_ref.as_deref(), Some("1"));
        assert_eq!(
            Frame::decode(&frame.encode(Vsn::V2), Vsn::V2).unwrap(),
            frame
        );

        let v1 = r#"{"topic":"phoenix","event":"heartbeat","payload":{},"ref":7}"#;
        let frame = Frame::decode(v1, Vsn::V1).unwrap();
        assert_eq!(frame.reference.as_deref(), Some("7"));
        let reply = frame.reply(true, json!({}));
        assert!(reply.encode(Vsn::V1).contains("\"status\":\"ok\""));
    }

    #[test]
    fn rejects_malformed_frames() {
        assert!(Frame::decode("[1,2]", Vsn::V2).is_none());
        assert!(Frame::decode("nope", Vsn::V2).is_none());
    }
}
