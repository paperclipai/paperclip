const GUIDANCE_WORDS: &[&str] = &[
    "a", "add", "after", "already", "also", "always", "an", "and", "are", "as", "ask", "at",
    "because", "before", "between", "but", "by", "can", "can't", "cannot", "check", "choose",
    "click", "copy", "could", "create", "did", "do", "does", "doesn't", "don't", "each", "every",
    "follow", "for", "from", "get", "go", "had", "has", "have", "how", "if", "in", "is", "it",
    "its", "just", "keep", "make", "may", "might", "must", "need", "needs", "never", "not", "of",
    "on", "only", "open", "or", "our", "paste", "per", "pick", "press", "run", "see", "select",
    "should", "since", "so", "still", "store", "stored", "that", "the", "their", "these", "they",
    "this", "those", "to", "under", "until", "use", "via", "visit", "was", "we", "were", "what",
    "when", "where", "which", "while", "who", "why", "will", "with", "without", "would", "you",
    "your",
];

const STATUS_WORDS: &[&str] = &[
    "absent",
    "configured",
    "disabled",
    "empty",
    "enabled",
    "expired",
    "invalid",
    "missing",
    "n/a",
    "no",
    "none",
    "optional",
    "pending",
    "present",
    "rejected",
    "required",
    "revoked",
    "rotated",
    "tbd",
    "unavailable",
    "unchanged",
    "unknown",
    "unset",
    "valid",
    "yes",
];

const CURRENCY_WORDS: &[&str] = &[
    "cent", "cents", "chf", "dollar", "dollars", "eur", "euro", "euros", "gbp", "pound", "pounds",
    "usd", "$", "€", "£", "¥",
];

const UNIT_WORDS: &[&str] = &[
    "adults",
    "bits",
    "bytes",
    "characters",
    "chars",
    "children",
    "credits",
    "day",
    "days",
    "digits",
    "guests",
    "hour",
    "hours",
    "letters",
    "minute",
    "minutes",
    "month",
    "months",
    "people",
    "percent",
    "points",
    "seconds",
    "tickets",
    "tokens",
    "week",
    "weeks",
    "words",
    "year",
    "years",
];

const COMPOUND_FIRST_WORDS: &[&str] = &[
    "all", "cross", "day", "early", "family", "follow", "full", "group", "half", "high", "late",
    "long", "low", "multi", "non", "one", "per", "pre", "rate", "read", "round", "self", "short",
    "two", "write",
];

const COMPOUND_LAST_WORDS: &[&str] = &[
    "based", "driven", "free", "level", "limited", "limiting", "only", "priority", "related",
    "specific", "wide",
];

const CURRENCY_SYMBOLS: &[char] = &['$', '€', '£', '¥'];

const MAX_INSPECTED_BYTES: usize = 512;

pub(super) struct ProseLabelValue {
    pub(super) start: usize,
    pub(super) is_ordinary: bool,
}

pub(super) fn inspect_prose_label_value(
    key: &str,
    key_is_compound: bool,
    text: &str,
) -> ProseLabelValue {
    let label_end = closing_emphasis_length(text);
    let value = text[label_end..].trim_start_matches(|value: char| value.is_ascii_whitespace());
    let value_start = text.len() - value.len();
    let has_gap = text[label_end..].starts_with(char::is_whitespace);
    let marker_length = if has_gap {
        list_marker_length(value, text[label_end..value_start].contains(['\n', '\r']))
    } else {
        0
    };
    let value = &value[marker_length..];
    let is_ordinary = has_gap
        && match (value.chars().next(), marker_length > 0) {
            (Some('\\'), _) | (Some('"' | '\''), false) => false,
            (Some(quote @ ('"' | '\'')), true) => {
                is_ordinary_quoted_list_item(key, key_is_compound, &value[1..], quote)
            }
            (_, true) => is_ordinary_list_item(key, key_is_compound, value),
            (_, false) => is_ordinary_labelled_value(key, key_is_compound, value),
        };
    ProseLabelValue {
        start: value_start + marker_length,
        is_ordinary,
    }
}

pub(super) fn is_ordinary_unlabelled_value(
    key: &str,
    key_is_compound: bool,
    value: &str,
    following_text: &str,
    quote: Option<(u8, usize)>,
) -> bool {
    match quote {
        _ if key_is_compound => false,
        Some((quote, 0)) => is_ordinary_quoted_title(key, following_text, char::from(quote)),
        Some(_) => false,
        None => is_ordinary_adjacent_value(key, value),
    }
}

fn list_marker_length(text: &str, starts_on_new_line: bool) -> usize {
    let (line, _) = inspected_line(text);
    let Some((marker, item)) = line.split_once([' ', '\t']) else {
        return 0;
    };
    let item = item.trim_start();
    if item.is_empty() || !is_list_marker(marker, starts_on_new_line) {
        return 0;
    }
    line.len() - item.len()
}

fn is_ordinary_list_item(key: &str, key_is_compound: bool, text: &str) -> bool {
    let (line, _) = inspected_line(text);
    let mut words = line.split_whitespace();
    let first = words.next().unwrap_or_default();
    is_ordinary_labelled_value(key, key_is_compound, text)
        || (key != "authorization"
            && !key_is_compound
            && words.next().is_some()
            && is_ordinary_adjacent_value(key, first))
}

fn is_ordinary_quoted_list_item(key: &str, key_is_compound: bool, text: &str, quote: char) -> bool {
    let Some((item, rest)) = split_closed_quote(text, quote) else {
        return false;
    };
    let (rest, _) = inspected_line(rest);
    key != "authorization"
        && !is_password(key)
        && !key_is_compound
        && item.starts_with(char::is_uppercase)
        && !trimmed(rest.trim()).is_empty()
        && item.split_whitespace().all(is_plain_word)
}

fn is_ordinary_labelled_value(key: &str, key_is_compound: bool, text: &str) -> bool {
    let (line, line_is_complete) = inspected_line(text);
    let words = line.split_whitespace().collect::<Vec<_>>();
    let Some(first) = words.first().copied() else {
        return false;
    };
    let has_more = words.len() > 1;
    if !has_more && is_list_marker(first, false) {
        return true;
    }
    let first = trimmed(first);
    let guidance = has_more && is_listed(first, GUIDANCE_WORDS);
    let status = is_listed(first, STATUS_WORDS) && (has_more || !is_password(key));
    if key == "authorization" {
        let explains = words
            .get(1)
            .is_none_or(|word| is_listed(trimmed(word), GUIDANCE_WORDS));
        return line_is_complete
            && status
            && explains
            && words
                .iter()
                .map(|word| trimmed(word))
                .all(|word| word.is_empty() || is_plain_word(word) || is_short_count(word));
    }
    guidance
        || status
        || is_amount(key, &words)
        || (!key_is_compound
            && is_everyday_value(key, first)
            && (key == "ticket" || (has_more && is_plain_word(trimmed(words[1])))))
}

fn is_ordinary_adjacent_value(key: &str, value: &str) -> bool {
    let value = trimmed(value);
    (!is_password(key)
        && (is_familiar_compound(value)
            || is_word_pair_with_slash(value)
            || is_calendar_value(value)))
        || is_everyday_value(key, value)
}

fn is_ordinary_quoted_title(key: &str, text: &str, quote: char) -> bool {
    if !is_everyday_label(key) {
        return false;
    }
    let Some((title, _)) = split_closed_quote(text, quote) else {
        return false;
    };
    (title.split_whitespace().nth(1).is_some() || (key == "ticket" && is_reference(title)))
        && title
            .split_whitespace()
            .map(trimmed)
            .all(|word| word.is_empty() || is_short_count(word) || is_everyday_value(key, word))
}

fn split_closed_quote(text: &str, quote: char) -> Option<(&str, &str)> {
    let (quoted, rest) = inspected_prefix(text).split_once(quote)?;
    (closes_quote(rest) && later_quotes_are_paired(rest, quote) && !quoted.contains(['\n', '\r']))
        .then_some((quoted, rest))
}

const MARKDOWN_MARKS: [char; 4] = ['*', '_', '~', '`'];

fn closes_quote(after: &str) -> bool {
    let after = after.trim_start_matches(MARKDOWN_MARKS);
    after.chars().next().is_none_or(|next| {
        next.is_whitespace() || matches!(next, '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}')
    })
}

fn opens_quote(before: &str) -> bool {
    before
        .trim_end_matches(MARKDOWN_MARKS)
        .chars()
        .next_back()
        .is_some_and(|last| last.is_whitespace() || matches!(last, '(' | '[' | '{' | ','))
}

fn later_quotes_are_paired(rest: &str, quote: char) -> bool {
    let mut is_open = false;
    for (index, _) in rest.match_indices(quote) {
        if quote == '\'' && is_contraction_apostrophe(rest, index) {
            continue;
        }
        let is_delimiter = if is_open {
            closes_quote(&rest[index + 1..])
        } else {
            opens_quote(&rest[..index])
        };
        if !is_delimiter {
            return false;
        }
        is_open = !is_open;
    }
    !is_open
}

fn is_contraction_apostrophe(text: &str, index: usize) -> bool {
    let is_punctuation = |value: char| {
        MARKDOWN_MARKS.contains(&value)
            || matches!(
                value,
                '"' | '(' | ')' | '[' | ']' | '{' | '}' | '.' | ',' | ';' | ':' | '!' | '?'
            )
    };
    let before = text[..index]
        .rsplit(char::is_whitespace)
        .next()
        .unwrap_or_default()
        .trim_start_matches(is_punctuation);
    let after = text[index + 1..]
        .split(char::is_whitespace)
        .next()
        .unwrap_or_default()
        .trim_end_matches(is_punctuation)
        .to_lowercase();
    !before.is_empty()
        && before.chars().all(char::is_alphabetic)
        && matches!(after.as_str(), "d" | "ll" | "m" | "re" | "s" | "t" | "ve")
}

fn closing_emphasis_length(text: &str) -> usize {
    let length = text
        .bytes()
        .take_while(|value| matches!(value, b'*' | b'_'))
        .count();
    let closes = (1..=3).contains(&length)
        && text[length..]
            .chars()
            .next()
            .is_some_and(char::is_whitespace);
    if closes {
        length
    } else {
        0
    }
}

fn inspected_prefix(text: &str) -> &str {
    let mut end = text.len().min(MAX_INSPECTED_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn inspected_line(text: &str) -> (&str, bool) {
    let prefix = inspected_prefix(text);
    match prefix.split_once(['\n', '\r']) {
        Some((line, _)) => (line, true),
        None => (prefix, prefix.len() == text.len()),
    }
}

fn trimmed(word: &str) -> &str {
    word.trim_start_matches(['(', '[', '*', '_', '“', '‘', '"', '\''])
        .trim_end_matches([
            ')', ']', '*', '_', '”', '’', '"', '\'', '.', ',', ';', ':', '!', '?', '…',
        ])
}

fn is_listed(word: &str, list: &[&str]) -> bool {
    has_plain_case(word) && list.contains(&word.to_lowercase().replace('’', "'").as_str())
}

fn is_password(key: &str) -> bool {
    matches!(key, "password" | "passwd" | "secret")
}

fn is_everyday_label(key: &str) -> bool {
    matches!(key, "ticket" | "cookie")
}

fn is_everyday_value(key: &str, word: &str) -> bool {
    is_everyday_label(key)
        && (is_plain_word(word)
            || is_familiar_compound(word)
            || (key == "ticket" && (is_reference(word) || is_plain_link(word))))
}

fn is_list_marker(word: &str, may_be_numbered: bool) -> bool {
    let is_bullet = word == "*"
        || (word.chars().count() <= 3
            && word
                .chars()
                .all(|value| matches!(value, '-' | '–' | '—' | '•' | '…' | '|' | '>' | '#')));
    let is_number = word
        .strip_suffix(['.', ')'])
        .is_some_and(|digits| is_digits(digits, 2));
    is_bullet || (may_be_numbered && is_number)
}

fn has_plain_case(word: &str) -> bool {
    word.chars().skip(1).all(|value| !value.is_uppercase())
        || (word.chars().count() <= 5 && word.chars().all(|value| !value.is_lowercase()))
}

fn is_plain_word(word: &str) -> bool {
    (1..=16).contains(&word.chars().count())
        && word
            .chars()
            .all(|value| value.is_alphabetic() || matches!(value, '\'' | '’'))
        && has_plain_case(word)
}

fn is_digits(value: &str, maximum: usize) -> bool {
    (1..=maximum).contains(&value.len()) && value.bytes().all(|digit| digit.is_ascii_digit())
}

fn is_short_count(word: &str) -> bool {
    is_digits(word, 2)
}

fn is_number(word: &str) -> bool {
    word.starts_with(|value: char| value.is_ascii_digit())
        && word
            .chars()
            .all(|value| value.is_ascii_digit() || matches!(value, '.' | ',' | '-' | '–'))
        && word.chars().filter(char::is_ascii_digit).count() <= 7
}

fn is_amount(key: &str, words: &[&str]) -> bool {
    let first = trimmed(words[0]);
    let next = words.get(1).map(|word| trimmed(word)).unwrap_or_default();
    let next_is_measure = is_listed(next, CURRENCY_WORDS) || is_listed(next, UNIT_WORDS);
    let resembles_code = |number: &str| {
        !is_everyday_label(key)
            && number
                .split(|value: char| !value.is_ascii_digit())
                .any(|digits| digits.len() > 3)
    };
    if [first, next].into_iter().any(resembles_code) {
        return false;
    }
    if is_number(first) {
        return next_is_measure
            || (is_short_count(first) && next.chars().count() > 1 && is_plain_word(next));
    }
    if is_listed(first, CURRENCY_WORDS) {
        return is_number(next);
    }
    let without_symbol = first
        .strip_prefix(CURRENCY_SYMBOLS)
        .or_else(|| first.strip_suffix(CURRENCY_SYMBOLS))
        .or_else(|| first.strip_suffix('%'));
    !is_password(key) && without_symbol.is_some_and(is_number)
}

fn is_reference(word: &str) -> bool {
    let number = word.strip_prefix('#').unwrap_or(word);
    is_digits(number, 9)
        || word.rsplit_once('-').is_some_and(|(project, number)| {
            (1..=10).contains(&project.len())
                && project.bytes().all(|value| value.is_ascii_alphabetic())
                && has_plain_reference_case(project)
                && is_digits(number, 7)
        })
}

fn has_plain_reference_case(project: &str) -> bool {
    project.bytes().all(|value| value.is_ascii_uppercase())
        || project.bytes().all(|value| value.is_ascii_lowercase())
}

fn is_plain_link(word: &str) -> bool {
    let Some(rest) = word
        .strip_prefix("https://")
        .or_else(|| word.strip_prefix("http://"))
    else {
        return false;
    };
    rest.split(['/', '-', '.', '_'])
        .all(|part| part.is_empty() || is_plain_word(part) || is_digits(part, 9))
}

fn is_familiar_compound(word: &str) -> bool {
    let lowercase = word.to_lowercase();
    let parts = lowercase.split('-').collect::<Vec<_>>();
    has_plain_case(word)
        && parts.len() == 2
        && parts.iter().all(|part| is_plain_word(part))
        && (COMPOUND_FIRST_WORDS.contains(&parts[0]) || COMPOUND_LAST_WORDS.contains(&parts[1]))
}

fn is_word_pair_with_slash(word: &str) -> bool {
    let parts = word.split('/').collect::<Vec<_>>();
    parts.len() == 2
        && parts
            .iter()
            .all(|part| part.len() > 2 && is_plain_word(part))
}

fn is_calendar_value(word: &str) -> bool {
    let parts = word.split('-').collect::<Vec<_>>();
    match parts.as_slice() {
        [year, end] => is_year(year) && (is_year(end) || is_two_digits(end)),
        [year, month, day] => is_year(year) && is_two_digits(month) && is_two_digits(day),
        _ => false,
    }
}

fn is_year(value: &str) -> bool {
    value.len() == 4 && is_digits(value, 4) && (value.starts_with("19") || value.starts_with("20"))
}

fn is_two_digits(value: &str) -> bool {
    value.len() == 2 && is_digits(value, 2)
}
