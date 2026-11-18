//! Ad lead form adapters: Meta Lead Ads and Google Ads lead forms, plus the saved
//! column rules. Port of `src/lib/providers/{lead-field-mapping,meta-lead-adapter,
//! google-lead-form-adapter}.ts`.

use std::collections::HashMap;

use serde_json::{Map, Value};

use crate::js;

/// One saved rule: an ads account's own column name and the CRM field it fills.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct FieldMappingRule {
    pub external_field: String,
    pub canonical_field: String,
}

/// CRM fields an ad-form column can fill. Source, branch and the provider's lead id
/// come from the connection and the event, never from a form column.
pub const AD_MAPPABLE_FIELDS: [&str; 7] = [
    "customerName",
    "phone",
    "email",
    "location",
    "campaign",
    "interestedModel",
    "sourceDetail",
];

/// The canonical lead an adapter produces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalLead {
    pub source: String,
    pub customer_name: String,
    pub phone: String,
    pub email: Option<String>,
    pub location: Option<String>,
    pub campaign: Option<String>,
    pub interested_model: Option<String>,
    pub source_detail: Option<String>,
    pub external_lead_id: String,
}

/// Values picked out of a provider's columns by the saved rules. Column names match
/// case-insensitively; a rule wins over the adapter's built-in column guesses.
pub fn mapped_values(
    columns: &HashMap<String, String>,
    rules: &[FieldMappingRule],
) -> HashMap<&'static str, String> {
    let mut values = HashMap::new();
    for rule in rules {
        let Some(field) = AD_MAPPABLE_FIELDS
            .iter()
            .find(|field| **field == rule.canonical_field)
        else {
            continue;
        };
        if values.contains_key(field) {
            continue;
        }
        let column = rule.external_field.trim();
        let value = columns
            .get(column)
            .or_else(|| columns.get(&column.to_lowercase()))
            .or_else(|| columns.get(&column.to_uppercase()));
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            values.insert(*field, value.clone());
        }
    }
    values
}

/// Digits and `+` only; a number without `+` is read as Indian.
pub fn normalize_provider_phone(phone: &str) -> String {
    let normalized: String = phone
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    if normalized.starts_with('+') {
        normalized
    } else {
        format!("+91{}", normalized.trim_start_matches('0'))
    }
}

fn joined(parts: &[Option<&String>], separator: &str) -> String {
    parts
        .iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .map(|part| part.as_str())
        .collect::<Vec<_>>()
        .join(separator)
}

/// `normalizeMetaLead`: the Graph lead object to a canonical lead.
pub fn normalize_meta_lead(
    payload: &Value,
    external_lead_id: &str,
    source_detail: Option<&str>,
    rules: &[FieldMappingRule],
) -> Result<CanonicalLead, &'static str> {
    let lead = payload.as_object().ok_or("META_LEAD_FIELDS_MISSING")?;
    let field_data = lead
        .get("field_data")
        .and_then(Value::as_array)
        .ok_or("META_LEAD_FIELDS_MISSING")?;
    let mut fields: HashMap<String, String> = HashMap::new();
    for field in field_data {
        let name = js::text(field.get("name")).map(|name| name.to_lowercase());
        let value = field
            .get("values")
            .and_then(Value::as_array)
            .and_then(|values| js::text(values.first()));
        if let (Some(name), Some(value)) = (name, value) {
            fields.insert(name, value);
        }
    }
    // Ad-level attributes are mappable too, such as ad_name onto campaign.
    let mut columns = fields.clone();
    for key in [
        "campaign_name",
        "campaign_id",
        "ad_name",
        "ad_id",
        "form_id",
    ] {
        if let Some(value) = js::text(lead.get(key))
            && !columns.contains_key(key)
        {
            columns.insert(key.into(), value);
        }
    }
    let mapped = mapped_values(&columns, rules);
    let get = |key: &str| fields.get(key).cloned();
    let customer_name = mapped
        .get("customerName")
        .cloned()
        .or_else(|| get("full_name"))
        .or_else(|| get("name"))
        .unwrap_or_else(|| {
            joined(&[fields.get("first_name"), fields.get("last_name")], " ")
                .trim()
                .to_owned()
        });
    let phone = mapped
        .get("phone")
        .cloned()
        .or_else(|| get("phone_number"))
        .or_else(|| get("phone"))
        .or_else(|| get("mobile_number"))
        .or_else(|| get("mobile"));
    let (false, Some(phone)) = (customer_name.is_empty(), phone) else {
        return Err("META_LEAD_MINIMUM_FIELDS_MISSING");
    };
    let platform = js::text(lead.get("platform")).map(|platform| platform.to_lowercase());
    let location = mapped
        .get("location")
        .cloned()
        .or_else(|| get("location"))
        .or_else(|| {
            Some(joined(&[fields.get("city"), fields.get("state")], ", "))
                .filter(|text| !text.is_empty())
        });
    Ok(CanonicalLead {
        source: if platform.as_deref() == Some("instagram") {
            "Instagram"
        } else {
            "Facebook"
        }
        .into(),
        customer_name,
        phone: normalize_provider_phone(&phone),
        email: mapped.get("email").cloned().or_else(|| get("email")),
        location,
        campaign: mapped
            .get("campaign")
            .cloned()
            .or_else(|| js::text(lead.get("campaign_name")))
            .or_else(|| get("campaign")),
        interested_model: mapped
            .get("interestedModel")
            .cloned()
            .or_else(|| get("interested_model"))
            .or_else(|| get("car_model"))
            .or_else(|| get("model")),
        source_detail: Some(
            mapped
                .get("sourceDetail")
                .cloned()
                .or_else(|| source_detail.map(str::to_owned))
                .unwrap_or_else(|| "Meta Lead Ads".into()),
        ),
        external_lead_id: external_lead_id.to_owned(),
    })
}

#[derive(Debug, Clone)]
pub struct GoogleLeadEnvelope {
    pub lead_id: String,
    pub google_key: String,
    pub form_id: Option<String>,
    pub campaign_id: Option<String>,
    pub is_test: bool,
    pub raw: Map<String, Value>,
}

/// `parseGoogleLeadEnvelope`
pub fn parse_google_envelope(payload: &Value) -> Result<GoogleLeadEnvelope, &'static str> {
    let root = payload.as_object().ok_or("GOOGLE_LEAD_ENVELOPE_INVALID")?;
    let lead_id = js::text_or_number(root.get("lead_id"));
    let google_key = js::text_or_number(root.get("google_key"));
    let (Some(lead_id), Some(google_key), true) = (
        lead_id,
        google_key,
        root.get("user_column_data").is_some_and(Value::is_array),
    ) else {
        return Err("GOOGLE_LEAD_ENVELOPE_INVALID");
    };
    Ok(GoogleLeadEnvelope {
        lead_id,
        google_key,
        form_id: js::text_or_number(root.get("form_id")),
        campaign_id: js::text_or_number(root.get("campaign_id")),
        is_test: root.get("is_test") == Some(&Value::Bool(true)),
        raw: root.clone(),
    })
}

/// `normalizeGoogleLead`
pub fn normalize_google_lead(
    envelope: &GoogleLeadEnvelope,
    rules: &[FieldMappingRule],
) -> Result<CanonicalLead, &'static str> {
    let mut fields: HashMap<String, String> = HashMap::new();
    for column in envelope
        .raw
        .get("user_column_data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(value) = js::text_or_number(column.get("string_value")) else {
            continue;
        };
        if let Some(id) = js::text_or_number(column.get("column_id")) {
            fields.insert(id.to_uppercase(), value.clone());
        }
        if let Some(name) = js::text_or_number(column.get("column_name")) {
            fields.insert(name.to_lowercase(), value);
        }
    }
    let mapped = mapped_values(&fields, rules);
    let get = |key: &str| fields.get(key).cloned();
    let customer_name = mapped
        .get("customerName")
        .cloned()
        .or_else(|| get("FULL_NAME"))
        .or_else(|| get("full name"))
        .unwrap_or_else(|| {
            joined(&[fields.get("FIRST_NAME"), fields.get("LAST_NAME")], " ")
                .trim()
                .to_owned()
        });
    let phone = mapped
        .get("phone")
        .cloned()
        .or_else(|| get("PHONE_NUMBER"))
        .or_else(|| get("phone number"))
        .or_else(|| get("user phone"));
    let (false, Some(phone)) = (customer_name.is_empty(), phone) else {
        return Err("GOOGLE_LEAD_MINIMUM_FIELDS_MISSING");
    };
    Ok(CanonicalLead {
        source: "Google Ads".into(),
        customer_name,
        phone: normalize_provider_phone(&phone),
        email: mapped
            .get("email")
            .cloned()
            .or_else(|| get("EMAIL"))
            .or_else(|| get("user email")),
        location: mapped
            .get("location")
            .cloned()
            .or_else(|| get("CITY"))
            .or_else(|| get("city"))
            .or_else(|| get("POSTAL_CODE"))
            .or_else(|| get("postal code")),
        campaign: mapped
            .get("campaign")
            .cloned()
            .or_else(|| envelope.campaign_id.clone()),
        interested_model: mapped
            .get("interestedModel")
            .cloned()
            .or_else(|| get("INTERESTED_MODEL"))
            .or_else(|| get("preferred model"))
            .or_else(|| get("what is your preferred model?")),
        source_detail: Some(mapped.get("sourceDetail").cloned().unwrap_or_else(|| {
            envelope.form_id.as_ref().map_or_else(
                || "Google Lead Form".to_owned(),
                |form| format!("Google Lead Form {form}"),
            )
        })),
        external_lead_id: envelope.lead_id.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rule(external: &str, canonical: &str) -> FieldMappingRule {
        FieldMappingRule {
            external_field: external.into(),
            canonical_field: canonical.into(),
        }
    }

    #[test]
    fn normalizes_meta_leads() {
        let lead = json!({
            "platform": "IG", "campaign_name": "Diwali", "ad_name": "Elevate reel",
            "field_data": [
                { "name": "First_Name", "values": ["Ravi"] },
                { "name": "last_name", "values": [" Kumar "] },
                { "name": "phone_number", "values": ["098-765 43210"] },
                { "name": "city", "values": ["Bengaluru"] },
                { "name": "empty", "values": [""] },
            ]
        });
        let canonical = normalize_meta_lead(
            &lead,
            "L1",
            Some("Meta Lead Ads"),
            &[rule(" AD_NAME ", "campaign")],
        )
        .unwrap();
        assert_eq!(canonical.customer_name, "Ravi Kumar");
        assert_eq!(canonical.phone, "+919876543210");
        assert_eq!(canonical.source, "Facebook");
        assert_eq!(canonical.campaign.as_deref(), Some("Elevate reel"));
        assert_eq!(canonical.location.as_deref(), Some("Bengaluru"));
        assert_eq!(
            normalize_meta_lead(&json!({ "field_data": [] }), "L", None, &[]).unwrap_err(),
            "META_LEAD_MINIMUM_FIELDS_MISSING"
        );
        assert_eq!(
            normalize_meta_lead(&json!({}), "L", None, &[]).unwrap_err(),
            "META_LEAD_FIELDS_MISSING"
        );
    }

    #[test]
    fn normalizes_google_leads() {
        let envelope = parse_google_envelope(&json!({
            "lead_id": 42, "google_key": "k", "form_id": "F9", "campaign_id": 7,
            "user_column_data": [
                { "column_id": "full_name", "string_value": "Asha" },
                { "column_name": "User Phone", "string_value": "+91 99999 11111" },
                { "column_id": "CITY", "string_value": "Pune" },
            ]
        }))
        .unwrap();
        assert_eq!(envelope.lead_id, "42");
        let canonical = normalize_google_lead(&envelope, &[]).unwrap();
        assert_eq!(canonical.customer_name, "Asha");
        assert_eq!(canonical.phone, "+919999911111");
        assert_eq!(canonical.campaign.as_deref(), Some("7"));
        assert_eq!(
            canonical.source_detail.as_deref(),
            Some("Google Lead Form F9")
        );
        assert!(parse_google_envelope(&json!({ "lead_id": "x", "google_key": "k" })).is_err());
    }
}
