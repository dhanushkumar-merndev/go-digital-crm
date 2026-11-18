//! The email interface. `integrations::email` provides Brevo (production) and SMTP
//! (Mailpit locally) behind it, so auth mail, report mail and notices share one path.

use futures::future::BoxFuture;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingEmail {
    pub to: String,
    pub subject: String,
    pub html: String,
    pub text: String,
    /// Short label for logs and provider tags, e.g. `auth.invite`.
    pub tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentEmail {
    /// The provider's message ID when it returns one.
    pub provider_message_id: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum EmailError {
    #[error("email provider rejected the message: {0}")]
    Rejected(String),
    #[error("email provider unavailable: {0}")]
    Unavailable(String),
}

pub trait EmailSender: Send + Sync + 'static {
    fn send<'a>(&'a self, email: &'a OutgoingEmail)
    -> BoxFuture<'a, Result<SentEmail, EmailError>>;
}

/// Keeps every message in memory. For tests and for running without a mail server.
#[derive(Default)]
pub struct MemoryEmailSender {
    pub sent: std::sync::Mutex<Vec<OutgoingEmail>>,
}

impl EmailSender for MemoryEmailSender {
    fn send<'a>(
        &'a self,
        email: &'a OutgoingEmail,
    ) -> BoxFuture<'a, Result<SentEmail, EmailError>> {
        Box::pin(async move {
            if let Ok(mut sent) = self.sent.lock() {
                sent.push(email.clone());
            }
            Ok(SentEmail {
                provider_message_id: None,
            })
        })
    }
}
