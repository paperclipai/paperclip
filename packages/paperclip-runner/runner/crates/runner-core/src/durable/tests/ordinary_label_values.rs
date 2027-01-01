#[test]
fn redaction_keeps_everyday_labels_readable() {
    for text in [
        "Ticket: 25 euros",
        "Family ticket: 25 euros",
        "**Family ticket:** 25 euros",
        "- *Ticket:* €25.50 per person",
        "Ticket: 25,50 € at the door",
        "Ticket: CHF 1,200",
        "Ticket: 25",
        "Ticket: free for children",
        "Ticket: VIP",
        "Ticket: non-refundable",
        "Ticket: für Familien",
        "Ticket: #4821",
        "Ticket: ENG-1234",
        "Ticket: https://github.com/paperclipai/paperclip/issues/28374",
        "See ticket https://tracker.example/browse/ENG-12 first.",
        "The ticket \"Fix login page\" is done.",
        "The ticket \"Fix login page\" and the ticket \"Fix logout page\" are done.",
        "The ticket \"fix login page\" is done.",
        "The ticket 'fix login' isn't done, and the ticket 'fix logout' is.",
        "The ticket \"fix login\" is done; see **\"next steps\"**.",
        "The ticket 'fix login' isn't done; see _'next steps'_ and `'notes'`.",
        "The ticket \"fix login\", \"fix logout\" (and \"fix signup\") aren't done.",
        "The ticket 'fix login' (isn't done), **it's** late, and \"it'll\" stay. IT'S big.",
        "A ticket round-trip costs more.",
        "E-ticket: 25 euros",
        "Cookie: chocolate chip",
        "Cookie: 3 euros",
        "The cookie \"consent banner\" text is gone.",
        "Token: 25 per guest",
        "Token: 1,500 credits",
        "The ticket \"ENG-1234\" is done.",
        "Token: $0.03",
        "Token: the unit that a model reads",
        "Token: missing",
        "Password: required for every guest",
        "Password: at least 12 characters",
        "Password: 12 characters or more",
        "Secret: use the vault",
        "Secret: never share it",
        "API key: required",
        "API key: not set",
        "API key: stored in the vault",
        "api-token: expired",
        "Credential: a valid passport",
        "Authorization: required for every guest",
        "How to create an API key:\n1. Open the settings\n2. Click Create",
        "Get your token:\n- Open the settings",
        "Reset your password:\n1. Open the settings\n2. Press Reset",
        "Get your token:\n- \"Settings\" page\n- don't share it",
        "Token:\n- rate-limiting applies per user\n- input/output counts differ",
        "Authorization:\n- required for every guest",
        "Token — input/output counts, and token input/output limits.",
        "Plan token rate-limiting for the API.",
        "Review the token 2026-12-31 report.",
    ] {
        assert_eq!(redact_text(text), text, "{text}");
        assert_eq!(
            sanitize_value(&json!({"text": text})),
            json!({"text": text}),
            "{text}"
        );
    }
}

#[test]
fn redaction_still_hides_credentials_behind_everyday_labels() {
    for (text, expected) in [
        (
            "Ticket: AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGhIjKlMnOpQ",
            "Ticket: [REDACTED]",
        ),
        (
            "**Ticket:** 9f3a8c7b2e1d4a5f6b7c8d9e0f1a2b3c",
            "**Ticket:** [REDACTED]",
        ),
        ("ticket: opaque-value", "ticket: [REDACTED]"),
        ("ticket=25", "ticket=[REDACTED]"),
        ("ticket=value", "ticket=[REDACTED]"),
        (r#"{"ticket":"value"}"#, r#"{"ticket":"[REDACTED]"}"#),
        (
            "Ticket: https://app.example/upload?ticket=abc",
            "Ticket: [REDACTED]",
        ),
        (
            "Ticket: https://app.example/t/9f3a8c7b2e1d4a5f",
            "Ticket: [REDACTED]",
        ),
        ("ticket \"9f3a8c7b2e1d\" failed", "ticket \"[REDACTED]\" failed"),
        ("Cookie: session=abc", "Cookie: [REDACTED]"),
        ("Set-Cookie: value", "Set-Cookie: [REDACTED]"),
        ("Cookie: opaque-value", "Cookie: [REDACTED]"),
        ("Token: value", "Token: [REDACTED]"),
        ("Token: 123456", "Token: [REDACTED]"),
        ("Token: 123456 credits", "Token: [REDACTED] credits"),
        ("Password: 4829 characters", "Password: [REDACTED] characters"),
        ("ticket \"abcdef\" failed", "ticket \"[REDACTED]\" failed"),
        ("cookie \"sessionid\" failed", "cookie \"[REDACTED]\" failed"),
        ("Token: 123456 expires soon", "Token: [REDACTED] expires soon"),
        ("**Token:** abc123def", "**Token:** [REDACTED]"),
        ("Cookie: sessionword", "Cookie: [REDACTED]"),
        ("Password: required", "Password: [REDACTED]"),
        ("Secret: none", "Secret: [REDACTED]"),
        ("Password: hunter2", "Password: [REDACTED]"),
        ("Password: correct horse", "Password: [REDACTED] horse"),
        ("Password: 482913", "Password: [REDACTED]"),
        ("Password: $1234", "Password: [REDACTED]"),
        ("**Password:** the", "**Password:** [REDACTED]"),
        (
            "Authorization:\n- Basic dXNlcjpwYXNz",
            "Authorization:\n- Basic [REDACTED]",
        ),
        (
            "Authorization:\n- Custom credential-value",
            "Authorization:\n- [REDACTED]",
        ),
        (
            "Authorization: - Bearer value",
            "Authorization: - Bearer [REDACTED]",
        ),
        ("Token:\n- mytoken failed", "Token:\n- [REDACTED] failed"),
        ("API key:\n- mytoken failed", "API key:\n- [REDACTED] failed"),
        (
            "Set-Cookie:\n- sessionword failed",
            "Set-Cookie:\n- [REDACTED] failed",
        ),
        (
            "Token:\n- \"mytoken\" failed",
            "Token:\n- \"[REDACTED]\" failed",
        ),
        (
            "Cookie:\n- \"sessionword\" failed",
            "Cookie:\n- \"[REDACTED]\" failed",
        ),
        ("Password:\n- two words", "Password:\n- [REDACTED] words"),
        (
            "Password:\n- \"patience\" for staging",
            "Password:\n- \"[REDACTED]\" for staging",
        ),
        ("Password:\n- \"patience\"", "Password:\n- \"[REDACTED]\""),
        ("Cookie:\n- \"sessionword\"", "Cookie:\n- \"[REDACTED]\""),
        (
            "Secret:\n- \"correct horse\"",
            "Secret:\n- \"[REDACTED]\"",
        ),
        ("Password:\n- \"hunter2\"", "Password:\n- \"[REDACTED]\""),
        ("Password:\n- hunter2", "Password:\n- [REDACTED]"),
        (
            "Token:\n1. abc123def for staging",
            "Token:\n1. [REDACTED] for staging",
        ),
        ("Password:\nhunter2", "Password:\n[REDACTED]"),
        ("Secret: banana", "Secret: [REDACTED]"),
        ("password=the usual", "password=[REDACTED] usual"),
        ("password correct-horse", "password [REDACTED]"),
        ("API key: abcdef1234567890", "API key: [REDACTED]"),
        ("OPENAI_API_KEY: value", "OPENAI_API_KEY: [REDACTED]"),
        ("Authorization: Token value", "Authorization: [REDACTED]"),
        (
            "Authorization: use key abc123def456",
            "Authorization: [REDACTED]",
        ),
        ("Authorization: use abcdef", "Authorization: [REDACTED]"),
        ("Authorization: required abcdef", "Authorization: [REDACTED]"),
        (
            "Authorization:\n- required abcdef",
            "Authorization:\n- [REDACTED]",
        ),
        ("password round-trip", "password [REDACTED]"),
        ("secret read-only", "secret [REDACTED]"),
        (
            "set-cookie \"chocolate chip\" failed",
            "set-cookie \"[REDACTED]\" failed",
        ),
        ("token 1234-5678", "token [REDACTED]"),
        (
            "ticket \"fix login\"abc123def456\" failed",
            "ticket \"[REDACTED]\" failed",
        ),
        (
            "ticket \"fix login\" abc123def456\" failed",
            "ticket \"[REDACTED]\" failed",
        ),
        (
            "ticket \"fix login\"\nabc123def456\" failed",
            "ticket \"[REDACTED]\" failed",
        ),
        (
            "ticket 'fix login' abc'def456' failed",
            "ticket '[REDACTED]' failed",
        ),
        (
            "ticket \"fix login\" abc\"def\"456 failed",
            "ticket \"[REDACTED]",
        ),
        (
            "ticket \"fix login\" abc**\"def\"**456 failed",
            "ticket \"[REDACTED]",
        ),
        (
            "ticket 'fix login' abc'def456 failed",
            "ticket '[REDACTED]",
        ),
        (
            "ticket 'fix login' abc123'def failed",
            "ticket '[REDACTED]",
        ),
        (
            "ticket 'fix login' abc123def's failed",
            "ticket '[REDACTED]",
        ),
        (
            "ticket 'fix login' abc't456 failed",
            "ticket '[REDACTED]",
        ),
        (
            "Ticket:\n- \"Fix login\"abc123def456\" failed",
            "Ticket:\n- \"[REDACTED]\" failed",
        ),
        (
            "Token:\n- \"Fix\" abc123def456\" failed",
            "Token:\n- \"[REDACTED]\" failed",
        ),
    ] {
        let redacted = redact_text(text);
        assert_eq!(redacted, expected, "{text}");
        assert_eq!(redact_text(&redacted), expected, "{text}");
    }
}

#[test]
fn redaction_hides_a_long_authorization_line_with_a_late_credential() {
    let text = format!(
        "Authorization: use {}abc123def456",
        "ordinary words ".repeat(200)
    );
    assert!(!redact_sensitive_text_values(&text).contains("abc123def456"));
}
