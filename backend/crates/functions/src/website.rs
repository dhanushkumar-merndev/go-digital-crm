//! `src/lib/providers/website-lead-adapter.ts`: the website chat widget and Lead API
//! settings, answer checks and the mapping onto the canonical lead. Kept to the TS rules
//! (JavaScript `\s`, `trim()`, UTF-16 lengths) so a widget saved by the web UI parses the
//! same here and a submission the Deno function took is taken here.

use std::sync::LazyLock;

use fancy_regex::Regex;
use reqwest::Url;
use serde_json::{Map, Value, json};

use crate::check::{self, is_js_space, js_len, js_trim};

pub const WEBSITE_PROVIDER_KEY: &str = "website";
pub const MODEL_NOT_SURE: &str = "Not sure yet";
pub const MAX_QUESTIONS: usize = 20;
pub const MAX_OPTIONS: usize = 12;
pub const MAX_ORIGINS: usize = 20;
pub const MAX_ANSWER_LENGTH: usize = 200;
pub const MAX_SUBMISSION_BYTES: usize = 16_000;

static PUBLIC_KEY: LazyLock<Regex> = LazyLock::new(|| check::pattern("^wpk_[A-Za-z0-9_-]{24,64}$"));
static LEAD_API_KEY: LazyLock<Regex> =
    LazyLock::new(|| check::pattern("^gdm_live_([A-Za-z0-9]{8,16})_([A-Za-z0-9_-]{32,64})$"));
static ORIGIN: LazyLock<Regex> = LazyLock::new(|| {
    check::pattern(
        "^https?://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$",
    )
});
static LOCAL_ORIGIN: LazyLock<Regex> =
    LazyLock::new(|| check::pattern("^http://(localhost|127\\.0\\.0\\.1)(:[0-9]+)?$"));
static QUESTION_ID: LazyLock<Regex> = LazyLock::new(|| check::pattern("^[a-z0-9_-]{1,40}$"));
static ACCENT: LazyLock<Regex> = LazyLock::new(|| check::pattern("^#[0-9a-fA-F]{6}$"));

/// `WEBSITE_PUBLIC_KEY_PATTERN`.
pub fn is_public_key(value: &str) -> bool {
    check::matches_pattern(&PUBLIC_KEY, value)
}

/// `LEAD_API_KEY_PATTERN.exec(value)?.[1]`: the key's public prefix.
pub fn lead_api_key_prefix(value: &str) -> Option<String> {
    LEAD_API_KEY
        .captures(value)
        .ok()
        .flatten()
        .and_then(|captures| captures.get(1).map(|prefix| prefix.as_str().to_owned()))
}

/// `http://localhost` or `http://127.0.0.1`, any port.
pub fn is_local_origin(value: &str) -> bool {
    check::matches_pattern(&LOCAL_ORIGIN, value)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuestionType {
    Text,
    Phone,
    Email,
    Choice,
    YesNo,
    ModelPicker,
    BranchPicker,
}

impl QuestionType {
    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "text" => Self::Text,
            "phone" => Self::Phone,
            "email" => Self::Email,
            "choice" => Self::Choice,
            "yes_no" => Self::YesNo,
            "model_picker" => Self::ModelPicker,
            "branch_picker" => Self::BranchPicker,
            _ => return None,
        })
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Phone => "phone",
            Self::Email => "email",
            Self::Choice => "choice",
            Self::YesNo => "yes_no",
            Self::ModelPicker => "model_picker",
            Self::BranchPicker => "branch_picker",
        }
    }
}

struct FieldSpec {
    label: &'static str,
    kind: QuestionType,
    options: &'static [&'static str],
    /// Options map onto typed requirement values, so the admin cannot edit them.
    fixed_options: bool,
}

const BUDGET_RANGES: [(&str, i64, Option<i64>); 5] = [
    ("Under ₹5 lakh", 0, Some(500_000)),
    ("₹5–10 lakh", 500_000, Some(1_000_000)),
    ("₹10–15 lakh", 1_000_000, Some(1_500_000)),
    ("₹15–25 lakh", 1_500_000, Some(2_500_000)),
    ("Above ₹25 lakh", 2_500_000, None),
];
const BUDGET_LABELS: [&str; 5] = [
    BUDGET_RANGES[0].0,
    BUDGET_RANGES[1].0,
    BUDGET_RANGES[2].0,
    BUDGET_RANGES[3].0,
    BUDGET_RANGES[4].0,
];

/// `websiteFieldSpecs`; `None` is a field the adapter does not know.
fn field_spec(field: &str) -> Option<FieldSpec> {
    use QuestionType::*;
    let spec = |label, kind, options: &'static [&'static str], fixed_options| FieldSpec {
        label,
        kind,
        options,
        fixed_options,
    };
    Some(match field {
        "customer_name" => spec("Name", Text, &[], false),
        "phone" => spec("Mobile number", Phone, &[], false),
        "email" => spec("Email", Email, &[], false),
        "interested_model" => spec("Interested model", ModelPicker, &[], false),
        "variant" => spec("Variant", Text, &[], false),
        "fuel_type" => spec(
            "Fuel type",
            Choice,
            &["Petrol", "Diesel", "CNG", "Electric", "Hybrid"],
            false,
        ),
        "transmission" => spec("Transmission", Choice, &["Manual", "Automatic"], false),
        "budget" => spec("Budget", Choice, &BUDGET_LABELS, true),
        "purchase_timeline" => spec(
            "Purchase timeline",
            Choice,
            &[
                "Immediately",
                "Within 1 month",
                "1–3 months",
                "3–6 months",
                "Just exploring",
            ],
            false,
        ),
        "preferred_branch" => spec("Preferred showroom", BranchPicker, &[], false),
        "city" => spec("City", Text, &[], false),
        "finance_required" => spec("Finance required", YesNo, &[], false),
        "exchange_required" => spec("Exchange", YesNo, &[], false),
        "test_drive_required" => spec("Test drive", YesNo, &[], false),
        "preferred_contact_time" => spec(
            "Preferred call time",
            Choice,
            &["Morning", "Afternoon", "Evening"],
            false,
        ),
        "custom" => spec("Custom question", Text, &[], false),
        _ => return None,
    })
}

const LOCKED_FIELDS: [&str; 2] = ["customer_name", "phone"];

#[derive(Debug, Clone, PartialEq)]
pub struct Question {
    pub id: String,
    pub field: String,
    kind: QuestionType,
    pub prompt: String,
    pub options: Vec<String>,
    pub required: bool,
}

impl Question {
    pub fn is_model_picker(&self) -> bool {
        self.kind == QuestionType::ModelPicker
    }

    pub fn is_branch_picker(&self) -> bool {
        self.kind == QuestionType::BranchPicker
    }

    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "field": self.field,
            "type": self.kind.as_str(),
            "prompt": self.prompt,
            "options": self.options,
            "required": self.required,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WidgetConfig {
    pub widget_enabled: bool,
    pub api_enabled: bool,
    pub title: String,
    pub greeting: String,
    pub success_message: String,
    pub accent_color: String,
    pub allowed_origins: Vec<String>,
    pub questions: Vec<Question>,
}

impl WidgetConfig {
    pub fn questions_json(&self) -> Value {
        Value::Array(self.questions.iter().map(Question::to_json).collect())
    }

    pub fn to_json(&self) -> Value {
        json!({
            "widget_enabled": self.widget_enabled,
            "api_enabled": self.api_enabled,
            "title": self.title,
            "greeting": self.greeting,
            "success_message": self.success_message,
            "accent_color": self.accent_color,
            "allowed_origins": self.allowed_origins,
            "questions": self.questions_json(),
        })
    }
}

/// `value.replace(/\s+/g, ' ').trim()`, kept when non-empty and at most `max` units.
fn clean_text(value: Option<&Value>, max: usize) -> Option<String> {
    let raw = value?.as_str()?;
    let mut collapsed = String::with_capacity(raw.len());
    let mut in_space = false;
    for c in raw.chars() {
        if is_js_space(c) {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(c);
            in_space = false;
        }
    }
    let trimmed = js_trim(&collapsed);
    (!trimmed.is_empty() && js_len(trimmed) <= max).then(|| trimmed.to_owned())
}

/// `String(value)` for the JSON values an admin can paste into the origin list.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => match number.as_f64() {
            Some(float) => js_number_text(float),
            None => number.to_string(),
        },
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn js_number_text(number: f64) -> String {
    match check::js_value(number) {
        Value::Number(json) => json.to_string(),
        _ => number.to_string(),
    }
}

/// `normalizeWebsiteOrigin`: what admins paste ("www.x.com/", "HTTPS://X.com") as an exact
/// origin, `None` when it is not one.
pub fn normalize_origin(value: &str) -> Option<String> {
    let mut candidate = js_trim(value).to_lowercase();
    while candidate.ends_with('/') {
        candidate.pop();
    }
    if candidate.is_empty() {
        return None;
    }
    if !(candidate.starts_with("http://") || candidate.starts_with("https://")) {
        candidate = format!("https://{candidate}");
    }
    let url = Url::parse(&candidate).ok()?;
    let has_path = url.path() != "/";
    let has_query = url.query().is_some_and(|query| !query.is_empty());
    let has_fragment = url.fragment().is_some_and(|fragment| !fragment.is_empty());
    let has_user = !url.username().is_empty() || url.password().is_some_and(|p| !p.is_empty());
    if has_path || has_query || has_fragment || has_user {
        return None;
    }
    let origin = url.origin();
    if !origin.is_tuple() {
        return None;
    }
    let candidate = origin.ascii_serialization();
    if !check::matches_pattern(&ORIGIN, &candidate) {
        return None;
    }
    if candidate.starts_with("http://") && !is_local_origin(&candidate) {
        return None;
    }
    Some(candidate)
}

/// `parseWebsiteWidgetConfig`. The error is the message the admin sees.
pub fn parse_widget_config(input: Option<&Value>) -> Result<WidgetConfig, String> {
    let Some(source) = input.and_then(Value::as_object) else {
        return Err("Widget settings are missing.".into());
    };
    let title = clean_text(source.get("title"), 60);
    let greeting = clean_text(source.get("greeting"), 240);
    let success_message = clean_text(source.get("success_message"), 240);
    let Some(title) = title else {
        return Err("Enter a widget title (up to 60 characters).".into());
    };
    let Some(greeting) = greeting else {
        return Err("Enter a greeting (up to 240 characters).".into());
    };
    let Some(success_message) = success_message else {
        return Err("Enter a thank-you message (up to 240 characters).".into());
    };
    let accent = source
        .get("accent_color")
        .and_then(Value::as_str)
        .map(js_trim)
        .unwrap_or("");
    if !check::matches_pattern(&ACCENT, accent) {
        return Err("Accent colour must be a hex value like #2563eb.".into());
    }

    let empty = Vec::new();
    let raw_origins = source
        .get("allowed_origins")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    if raw_origins.len() > MAX_ORIGINS {
        return Err(format!("Add at most {MAX_ORIGINS} website domains."));
    }
    let mut origins: Vec<String> = Vec::new();
    for raw in raw_origins {
        let origin = raw.as_str().and_then(normalize_origin);
        let Some(origin) = origin else {
            return Err(format!(
                "\"{}\" is not a valid https website domain.",
                js_string(raw)
            ));
        };
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    let widget_enabled = source.get("widget_enabled") != Some(&Value::Bool(false));
    if widget_enabled && origins.is_empty() {
        return Err("Add at least one website domain where the chat widget will run.".into());
    }

    let raw_questions = source
        .get("questions")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    if raw_questions.len() < 2 || raw_questions.len() > MAX_QUESTIONS {
        return Err(format!("Use between 2 and {MAX_QUESTIONS} questions."));
    }
    let mut questions: Vec<Question> = Vec::new();
    for raw in raw_questions {
        let Some(question) = raw.as_object() else {
            return Err("A question is malformed.".into());
        };
        let field = question.get("field").and_then(Value::as_str).unwrap_or("");
        let Some(spec) = field_spec(field) else {
            return Err("A question uses an unknown field.".into());
        };
        let id = question.get("id").and_then(Value::as_str).unwrap_or("");
        if !check::matches_pattern(&QUESTION_ID, id) || questions.iter().any(|seen| seen.id == id) {
            return Err("Each question needs a unique id.".into());
        }
        if field != "custom" && questions.iter().any(|seen| seen.field == field) {
            return Err(format!("\"{}\" can only be asked once.", spec.label));
        }
        let kind = if field == "custom" {
            match question
                .get("type")
                .and_then(Value::as_str)
                .and_then(QuestionType::parse)
            {
                Some(kind @ (QuestionType::Text | QuestionType::Choice | QuestionType::YesNo)) => {
                    kind
                }
                _ => return Err("A custom question has an unsupported answer type.".into()),
            }
        } else {
            spec.kind
        };
        let Some(prompt) = clean_text(question.get("prompt"), 200) else {
            return Err(format!("Enter the question text for \"{}\".", spec.label));
        };
        let mut options: Vec<String> = Vec::new();
        if kind == QuestionType::Choice {
            if spec.fixed_options {
                options = spec
                    .options
                    .iter()
                    .map(|&option| option.to_owned())
                    .collect();
            } else {
                let raw_options = question
                    .get("options")
                    .and_then(Value::as_array)
                    .unwrap_or(&empty);
                for option in raw_options {
                    if let Some(option) = clean_text(Some(option), 60)
                        && !options.contains(&option)
                    {
                        options.push(option);
                    }
                }
                if options.len() < 2 || options.len() > MAX_OPTIONS {
                    return Err(format!(
                        "\"{prompt}\" needs 2 to {MAX_OPTIONS} answer options."
                    ));
                }
            }
        }
        let required =
            LOCKED_FIELDS.contains(&field) || question.get("required") == Some(&Value::Bool(true));
        questions.push(Question {
            id: id.to_owned(),
            field: field.to_owned(),
            kind,
            prompt,
            options,
            required,
        });
    }
    for field in LOCKED_FIELDS {
        if !questions.iter().any(|question| question.field == field) {
            let label = field_spec(field).map_or(field, |spec| spec.label);
            return Err(format!("The \"{label}\" question is required."));
        }
    }

    Ok(WidgetConfig {
        widget_enabled,
        api_enabled: source.get("api_enabled") != Some(&Value::Bool(false)),
        title,
        greeting,
        success_message,
        accent_color: accent.to_lowercase(),
        allowed_origins: origins,
        questions,
    })
}

/// `normalizeWebsitePhone`: E.164, with a bare 10-digit Indian mobile read as +91.
pub fn normalize_phone(value: &str) -> Option<String> {
    let trimmed = js_trim(value);
    let allowed = |c: char| c.is_ascii_digit() || "+()., -".contains(c);
    if js_len(trimmed) > 20 || trimmed.is_empty() || !trimmed.chars().all(allowed) {
        return None;
    }
    let digits: String = trimmed.chars().filter(char::is_ascii_digit).collect();
    if trimmed.starts_with('+') {
        return (8..=15)
            .contains(&digits.len())
            .then(|| format!("+{digits}"));
    }
    let local = digits.trim_start_matches('0');
    if local.len() == 10 {
        return local
            .starts_with(['6', '7', '8', '9'])
            .then(|| format!("+91{local}"));
    }
    if local.len() == 12 && local.starts_with("91") {
        return Some(format!("+{local}"));
    }
    None
}

/// `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
fn is_loose_email(value: &str) -> bool {
    if value.chars().any(is_js_space) {
        return false;
    }
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.contains('@') {
        return false;
    }
    domain
        .char_indices()
        .any(|(index, c)| c == '.' && index > 0 && index + 1 < domain.len())
}

fn yes_no(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(flag) => Some(*flag),
        Value::String(text) => match js_trim(text).to_lowercase().as_str() {
            "yes" | "y" | "true" => Some(true),
            "no" | "n" | "false" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

pub struct Branch {
    pub id: String,
    pub name: String,
    pub code: String,
}

pub struct AnswerContext<'a> {
    pub models: &'a [String],
    pub branches: &'a [Branch],
}

enum Answer {
    Text(String),
    Flag(bool),
}

/// `validateWebsiteAnswer`: `Ok(None)` is an optional question left empty; the display
/// text is what the transcript shows.
fn validate_answer(
    question: &Question,
    value: Option<&Value>,
    context: &AnswerContext<'_>,
) -> Result<Option<(Answer, Option<String>)>, &'static str> {
    let empty = match value {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => js_trim(text).is_empty(),
        Some(_) => false,
    };
    if empty {
        return if question.required {
            Err("This answer is required.")
        } else {
            Ok(None)
        };
    }
    let value = value.unwrap_or(&Value::Null);
    let text = |answer: String| Ok(Some((Answer::Text(answer), None)));
    match question.kind {
        QuestionType::Phone => match value.as_str().and_then(normalize_phone) {
            Some(phone) => text(phone),
            None => Err("Enter a valid mobile number."),
        },
        QuestionType::Email => {
            let email = value
                .as_str()
                .map(|email| js_trim(email).to_lowercase())
                .unwrap_or_default();
            if js_len(&email) <= 254 && is_loose_email(&email) {
                text(email)
            } else {
                Err("Enter a valid email address.")
            }
        }
        QuestionType::YesNo => match yes_no(value) {
            Some(flag) => Ok(Some((
                Answer::Flag(flag),
                Some(if flag { "Yes" } else { "No" }.to_owned()),
            ))),
            None => Err("Choose yes or no."),
        },
        QuestionType::Choice => {
            let answer = value.as_str().map(js_trim).unwrap_or("");
            if question.options.iter().any(|option| option == answer) {
                text(answer.to_owned())
            } else {
                Err("Choose one of the options.")
            }
        }
        QuestionType::ModelPicker => {
            let Some(answer) = clean_text(Some(value), 160) else {
                return Err("Choose a model.");
            };
            if !context.models.is_empty()
                && answer != MODEL_NOT_SURE
                && !context.models.contains(&answer)
            {
                return Err("Choose one of the listed models.");
            }
            text(answer)
        }
        QuestionType::BranchPicker => {
            let branch = value
                .as_str()
                .and_then(|id| context.branches.iter().find(|branch| branch.id == id));
            match branch {
                Some(branch) => Ok(Some((
                    Answer::Text(branch.id.clone()),
                    Some(branch.name.clone()),
                ))),
                None => Err("Choose a showroom."),
            }
        }
        QuestionType::Text => {
            let is_name = question.field == "customer_name";
            let minimum = if is_name { 2 } else { 1 };
            let max = if is_name { 160 } else { MAX_ANSWER_LENGTH };
            match clean_text(Some(value), max) {
                Some(answer) if js_len(&answer) >= minimum => text(answer),
                _ => Err("Enter a valid answer."),
            }
        }
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct MappedLead {
    pub customer_name: String,
    pub phone: String,
    pub email: Option<String>,
    pub interested_model: Option<String>,
    pub branch_id: Option<String>,
    pub requirements: Map<String, Value>,
    pub transcript: Vec<Value>,
}

/// `mapWebsiteChatAnswers`. The error carries the question it belongs to.
pub fn map_chat_answers(
    config: &WidgetConfig,
    answers: &Value,
    context: &AnswerContext<'_>,
) -> Result<MappedLead, (String, String)> {
    let empty = Map::new();
    let source = answers.as_object().unwrap_or(&empty);
    let mut lead = MappedLead::default();
    let (mut name, mut phone) = (None, None);
    for question in &config.questions {
        let result = validate_answer(question, source.get(&question.id), context)
            .map_err(|error| (error.to_owned(), question.id.clone()))?;
        let Some((answer, display)) = result else {
            continue;
        };
        let shown = display.unwrap_or_else(|| match &answer {
            Answer::Text(text) => text.clone(),
            Answer::Flag(flag) => flag.to_string(),
        });
        lead.transcript
            .push(json!({ "id": question.id, "question": question.prompt, "answer": shown }));
        let text = match &answer {
            Answer::Text(text) => Some(text.clone()),
            Answer::Flag(_) => None,
        };
        match question.field.as_str() {
            "customer_name" => name = text,
            "phone" => phone = text,
            "email" => lead.email = text,
            "interested_model" => {
                if let Some(model) = text.filter(|model| model != MODEL_NOT_SURE) {
                    lead.interested_model = Some(model);
                }
            }
            "preferred_branch" => lead.branch_id = text,
            "budget" => {
                let range = BUDGET_RANGES
                    .iter()
                    .find(|(label, _, _)| Some(*label) == text.as_deref());
                if let Some((_, min, max)) = range {
                    lead.requirements.insert("budget_min".into(), json!(min));
                    if let Some(max) = max {
                        lead.requirements.insert("budget_max".into(), json!(max));
                    }
                }
            }
            field @ ("variant" | "fuel_type" | "transmission" | "purchase_timeline") => {
                // An undefined value is dropped by JSON.stringify.
                if let Some(text) = text {
                    lead.requirements.insert(field.into(), Value::String(text));
                } else {
                    lead.requirements.remove(field);
                }
            }
            field @ ("finance_required" | "exchange_required" | "test_drive_required") => {
                let flag = matches!(answer, Answer::Flag(true));
                lead.requirements.insert(field.into(), Value::Bool(flag));
            }
            _ => {}
        }
    }
    match (name, phone) {
        (Some(name), Some(phone)) => {
            lead.customer_name = name;
            lead.phone = phone;
            Ok(lead)
        }
        _ => Err((
            "Name and mobile number are required.".into(),
            "phone".into(),
        )),
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct LeadApiPayload {
    pub customer_name: String,
    pub phone: String,
    pub email: Option<String>,
    pub interested_model: Option<String>,
    pub campaign: Option<String>,
    pub source_detail: Option<String>,
    pub branch_code: Option<String>,
    pub external_lead_id: Option<String>,
    pub city: Option<String>,
    pub message: Option<String>,
    pub requirements: Map<String, Value>,
}

fn blank(raw: Option<&Value>) -> bool {
    match raw {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => js_trim(text).is_empty(),
        Some(_) => false,
    }
}

fn optional_text(
    source: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<String>, String> {
    let raw = source.get(key);
    if blank(raw) {
        return Ok(None);
    }
    clean_text(raw, max)
        .map(Some)
        .ok_or_else(|| format!("{key} must be text up to {max} characters."))
}

fn optional_boolean(source: &Map<String, Value>, key: &str) -> Result<Option<Value>, String> {
    match source.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(flag)) => Ok(Some(Value::Bool(*flag))),
        Some(_) => Err(format!("{key} must be true or false.")),
    }
}

fn optional_amount(source: &Map<String, Value>, key: &str) -> Result<Option<Value>, String> {
    match source.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => match number.as_f64() {
            Some(amount) if amount.is_finite() && (0.0..=1_000_000_000.0).contains(&amount) => {
                Ok(Some(check::js_value(amount)))
            }
            _ => Err(format!("{key} must be a number between 0 and 1000000000.")),
        },
        Some(_) => Err(format!("{key} must be a number between 0 and 1000000000.")),
    }
}

/// `parseLeadApiPayload`. The error is returned to the API caller as is.
pub fn parse_lead_api_payload(input: &Value) -> Result<LeadApiPayload, String> {
    let Some(source) = input.as_object() else {
        return Err("The request body must be a JSON object.".into());
    };
    let name = clean_text(source.get("customer_name"), 160)
        .filter(|name| js_len(name) >= 2)
        .ok_or("customer_name is required (2 to 160 characters).")?;
    let phone = source
        .get("phone")
        .and_then(Value::as_str)
        .and_then(normalize_phone)
        .ok_or("phone must be a valid mobile number.")?;
    let mut email = None;
    if let Some(raw) = source.get("email").and_then(Value::as_str)
        && !js_trim(raw).is_empty()
    {
        let value = js_trim(raw).to_lowercase();
        if js_len(&value) > 254 || !is_loose_email(&value) {
            return Err("email is not a valid email address.".into());
        }
        email = Some(value);
    }
    let interested_model = optional_text(source, "interested_model", 160)?;
    let campaign = optional_text(source, "campaign", 200)?;
    let source_detail = optional_text(source, "source_detail", 200)?;
    let branch_code = optional_text(source, "branch_code", 40)?;
    let external_lead_id = optional_text(source, "external_lead_id", 200)?;
    let city = optional_text(source, "city", 120)?;
    let message = optional_text(source, "message", 1000)?;

    let empty = Map::new();
    let raw_requirements = match source.get("requirements") {
        None => &empty,
        Some(Value::Object(requirements)) => requirements,
        Some(_) => return Err("requirements must be an object.".into()),
    };
    let prefix = |error: String| format!("requirements.{error}");
    let mut requirements = Map::new();
    for (key, max) in [
        ("variant", 120),
        ("fuel_type", 40),
        ("transmission", 40),
        ("purchase_timeline", 60),
    ] {
        if let Some(value) = optional_text(raw_requirements, key, max).map_err(prefix)? {
            requirements.insert(key.into(), Value::String(value));
        }
    }
    for key in ["budget_min", "budget_max"] {
        if let Some(value) = optional_amount(raw_requirements, key).map_err(prefix)? {
            requirements.insert(key.into(), value);
        }
    }
    for key in [
        "finance_required",
        "exchange_required",
        "test_drive_required",
    ] {
        if let Some(value) = optional_boolean(raw_requirements, key).map_err(prefix)? {
            requirements.insert(key.into(), value);
        }
    }
    let amount = |key: &str| requirements.get(key).and_then(Value::as_f64);
    if let (Some(min), Some(max)) = (amount("budget_min"), amount("budget_max"))
        && max < min
    {
        return Err("requirements.budget_max must be at least budget_min.".into());
    }
    Ok(LeadApiPayload {
        customer_name: name,
        phone,
        email,
        interested_model,
        campaign,
        source_detail,
        branch_code,
        external_lead_id,
        city,
        message,
        requirements,
    })
}

/// `websiteEmbedSnippet`.
pub fn embed_snippet(crm_base_url: &str, public_key: &str) -> String {
    let base = crm_base_url.trim_end_matches('/');
    format!(
        "<script src=\"{base}/widget/v1/gdm-chat.js\" data-key=\"{public_key}\" async></script>"
    )
}

/// `string.slice(0, units)` in UTF-16 units, never splitting a character.
pub fn js_slice(value: &str, units: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in value.chars() {
        used += c.len_utf16();
        if used > units {
            break;
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn widget() -> Value {
        json!({
            "title": "  Chat   with us ",
            "greeting": "Hello",
            "success_message": "Thanks",
            "accent_color": "#2563EB",
            "allowed_origins": ["WWW.Dealer.com/", "https://dealer.com", "http://localhost:3000"],
            "questions": [
                { "id": "customer_name", "field": "customer_name", "prompt": "Name?" },
                { "id": "phone", "field": "phone", "prompt": "Phone?", "required": false },
                { "id": "budget", "field": "budget", "prompt": "Budget?", "options": ["x"] },
                { "id": "fin", "field": "finance_required", "prompt": "Loan?" },
                { "id": "q1", "field": "custom", "type": "choice", "prompt": "Colour?",
                  "options": [" Red ", "Red", "Blue", 3] },
                { "id": "showroom", "field": "preferred_branch", "prompt": "Where?" },
            ],
        })
    }

    #[test]
    fn widget_config_follows_the_adapter() {
        let config = parse_widget_config(Some(&widget())).expect("valid");
        assert_eq!(config.title, "Chat with us");
        assert_eq!(config.accent_color, "#2563eb");
        assert_eq!(
            config.allowed_origins,
            [
                "https://www.dealer.com",
                "https://dealer.com",
                "http://localhost:3000"
            ]
        );
        assert!(config.questions[1].required, "phone is always required");
        assert_eq!(
            config.questions[2].options.len(),
            5,
            "budget options are fixed"
        );
        assert_eq!(config.questions[4].options, ["Red", "Blue"]);
        assert!(config.widget_enabled && config.api_enabled);

        let mut broken = widget();
        broken["allowed_origins"] = json!(["http://dealer.com"]);
        assert_eq!(
            parse_widget_config(Some(&broken)),
            Err("\"http://dealer.com\" is not a valid https website domain.".into())
        );
        broken["allowed_origins"] = json!([[1, null, 2]]);
        assert_eq!(
            parse_widget_config(Some(&broken)),
            Err("\"1,,2\" is not a valid https website domain.".into())
        );
        let mut missing = widget();
        missing["questions"].as_array_mut().map(|q| q.remove(1));
        assert_eq!(
            parse_widget_config(Some(&missing)),
            Err("The \"Mobile number\" question is required.".into())
        );
        assert_eq!(
            normalize_origin("https://dealer.com/path"),
            None,
            "a path is not an origin"
        );
        assert_eq!(
            normalize_origin("dealer.com:443"),
            Some("https://dealer.com".into())
        );
    }

    #[test]
    fn answers_map_onto_the_lead() {
        let config = parse_widget_config(Some(&widget())).expect("valid");
        let branches = [Branch {
            id: "b1".into(),
            name: "MG Road".into(),
            code: "MG".into(),
        }];
        let context = AnswerContext {
            models: &[],
            branches: &branches,
        };
        let lead = map_chat_answers(
            &config,
            &json!({ "customer_name": "Ravi  Kumar", "phone": "098765 43210",
                     "budget": "₹5–10 lakh", "fin": "Yes", "q1": "Blue", "showroom": "b1" }),
            &context,
        )
        .expect("valid answers");
        assert_eq!(lead.customer_name, "Ravi Kumar");
        assert_eq!(lead.phone, "+919876543210");
        assert_eq!(lead.branch_id.as_deref(), Some("b1"));
        assert_eq!(
            Value::Object(lead.requirements),
            json!({ "budget_min": 500_000, "budget_max": 1_000_000, "finance_required": true })
        );
        assert_eq!(lead.transcript[3]["answer"], "Yes");
        assert_eq!(lead.transcript[5]["answer"], "MG Road");

        let error = map_chat_answers(&config, &json!({ "customer_name": "R" }), &context);
        assert_eq!(
            error,
            Err(("Enter a valid answer.".into(), "customer_name".into()))
        );
    }

    #[test]
    fn lead_api_payload_follows_the_adapter() {
        let lead = parse_lead_api_payload(&json!({
            "customer_name": "Ravi", "phone": "+44 20 7946 0958", "email": " A@B.co ",
            "campaign": "  ", "requirements": { "budget_min": 5e5, "finance_required": false },
        }))
        .expect("valid");
        assert_eq!(lead.phone, "+442079460958");
        assert_eq!(lead.email.as_deref(), Some("a@b.co"));
        assert_eq!(lead.campaign, None);
        assert_eq!(
            serde_json::to_string(&lead.requirements).unwrap_or_default(),
            r#"{"budget_min":500000,"finance_required":false}"#
        );
        let error = |body: Value| parse_lead_api_payload(&body).err();
        assert_eq!(
            error(json!({ "customer_name": "Ravi", "phone": "12345" })),
            Some("phone must be a valid mobile number.".into())
        );
        assert_eq!(
            error(json!({ "customer_name": "Ravi", "phone": "9876543210", "city": 5 })),
            Some("city must be text up to 120 characters.".into())
        );
        assert_eq!(
            error(json!({ "customer_name": "Ravi", "phone": "9876543210",
                          "requirements": { "budget_min": 10, "budget_max": 5 } })),
            Some("requirements.budget_max must be at least budget_min.".into())
        );
        assert_eq!(
            error(json!({ "customer_name": "Ravi", "phone": "9876543210", "requirements": null })),
            Some("requirements must be an object.".into())
        );
        assert_eq!(
            lead_api_key_prefix("gdm_live_AbCd1234_0123456789abcdefghijABCDEFGHIJ-_xy"),
            Some("AbCd1234".into())
        );
        assert_eq!(js_slice("a😀b", 2), "a");
    }
}
