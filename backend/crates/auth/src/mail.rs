//! The auth emails. Plain, short, no tracking: the link is the only content.

use platform::email::OutgoingEmail;

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn render(
    to: &str,
    subject: &str,
    intro: &str,
    button: &str,
    link: &str,
    tag: &str,
) -> OutgoingEmail {
    let safe_link = escape(link);
    let html = format!(
        "<!doctype html><html><body style=\"font-family:system-ui,sans-serif;color:#111;\
         max-width:520px;margin:0 auto;padding:24px\">\
         <h2 style=\"font-size:18px\">{subject}</h2><p>{intro}</p>\
         <p><a href=\"{safe_link}\" style=\"display:inline-block;background:#111;color:#fff;\
         padding:10px 16px;border-radius:6px;text-decoration:none\">{button}</a></p>\
         <p style=\"font-size:12px;color:#555\">If the button does not work, open this link:<br>\
         <span style=\"word-break:break-all\">{safe_link}</span></p>\
         <p style=\"font-size:12px;color:#555\">If you did not expect this email, you can ignore it.</p>\
         </body></html>",
        subject = escape(subject),
        intro = escape(intro),
        button = escape(button),
    );
    let text = format!(
        "{intro}\n\n{button}: {link}\n\nIf you did not expect this email, you can ignore it.\n"
    );
    OutgoingEmail {
        to: to.to_owned(),
        subject: subject.to_owned(),
        html,
        text,
        tag: tag.to_owned(),
    }
}

pub fn invite(to: &str, link: &str) -> OutgoingEmail {
    render(
        to,
        "You have been invited to Go Digital Marketing CRM",
        "An account has been created for you. Open the link to set your password and sign in.",
        "Accept invitation",
        link,
        "auth-invite",
    )
}

pub fn recovery(to: &str, link: &str) -> OutgoingEmail {
    render(
        to,
        "Reset your password",
        "We received a request to reset your Go Digital Marketing CRM password.",
        "Reset password",
        link,
        "auth-recovery",
    )
}

pub fn magic_link(to: &str, link: &str) -> OutgoingEmail {
    render(
        to,
        "Your sign-in link",
        "Use this link to sign in to Go Digital Marketing CRM. It works once.",
        "Sign in",
        link,
        "auth-magiclink",
    )
}

/// Sent once when an account locks after repeated failed sign-ins.
pub fn login_locked(to: &str, lock_seconds: i32, reset_link: &str) -> OutgoingEmail {
    let minutes = (lock_seconds.max(60) + 59) / 60;
    let wait = if minutes >= 60 {
        format!("{} hour(s)", (minutes + 59) / 60)
    } else {
        format!("{minutes} minutes")
    };
    let intro = format!(
        "There were several failed attempts to sign in to your Go Digital Marketing CRM account, \
         so sign-in is paused for {wait}. If this was not you, reset your password and tell \
         your administrator."
    );
    render(
        to,
        "Sign-in paused after failed attempts",
        &intro,
        "Reset password",
        reset_link,
        "auth-login-locked",
    )
}

/// A platform notice with one call to action. `lines` become separate paragraphs; all
/// text is escaped.
pub fn notice(
    to: &str,
    subject: &str,
    lines: &[String],
    button: &str,
    link: &str,
    tag: &str,
) -> OutgoingEmail {
    let mut email = render(
        to,
        subject,
        lines.first().map_or("", String::as_str),
        button,
        link,
        tag,
    );
    if lines.len() > 1 {
        let rest_html: String = lines[1..]
            .iter()
            .map(|line| format!("<p>{}</p>", escape(line)))
            .collect();
        email.html = email.html.replacen("</p>", &format!("</p>{rest_html}"), 1);
        let first = lines[0].as_str();
        email.text = email.text.replacen(first, &lines.join("\n\n"), 1);
    }
    email
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notice_escapes_every_line() {
        let email = notice(
            "a@b.co",
            "Decision",
            &["First <b>".to_owned(), "Second & last".to_owned()],
            "Open",
            "https://x",
            "notice",
        );
        assert!(email.html.contains("First &lt;b&gt;"));
        assert!(email.html.contains("<p>Second &amp; last</p>"));
        assert!(email.text.contains("First <b>\n\nSecond & last"));
    }

    #[test]
    fn escapes_the_link_in_html() {
        let email = invite("a@b.co", "https://x/verify?token=a&type=invite\"><script>");
        assert!(
            email
                .html
                .contains("token=a&amp;type=invite&quot;&gt;&lt;script&gt;")
        );
        assert!(!email.html.contains("<script>"));
        assert!(email.text.contains("https://x/verify?token=a&type=invite"));
    }
}
