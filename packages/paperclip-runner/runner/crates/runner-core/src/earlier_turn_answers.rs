use std::collections::BTreeSet;

use serde_json::Value;

const MAX_RETAINED_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, PartialEq)]
struct Answer {
    text: String,
    to_one_message: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct BeforeTool {
    tool_id: String,
    text: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct EarlierTurnAnswers {
    answers: Vec<Answer>,
    unanswered_messages: usize,
    since_last_tool: String,
    running_tools: BTreeSet<String>,
    seen_tools: BTreeSet<String>,
    reactions: BTreeSet<String>,
    before_last_tool: Option<BeforeTool>,
}

impl EarlierTurnAnswers {
    pub(crate) fn observe_text(&mut self, text: &str, starts_new_message: bool) {
        if starts_new_message && !self.since_last_tool.is_empty() {
            self.since_last_tool.push_str("\n\n");
        }
        if self.since_last_tool.len() + text.len() <= MAX_RETAINED_BYTES {
            self.since_last_tool.push_str(text);
        }
    }

    pub(crate) fn observe_tool(&mut self, tool: &Value) {
        let field = |name: &str| tool.get(name).and_then(Value::as_str).unwrap_or_default();
        let id = field("toolCallId");
        if names_reaction(field("title")) {
            self.reactions.insert(id.to_owned());
            self.running_tools.remove(id);
            if let Some(before) = self.before_last_tool.take_if(|before| before.tool_id == id) {
                self.since_last_tool.insert_str(0, &before.text);
            }
        }
        if self.reactions.contains(id) {
            return;
        }
        let text = std::mem::take(&mut self.since_last_tool);
        if self.seen_tools.insert(id.to_owned()) {
            self.before_last_tool = Some(BeforeTool {
                tool_id: id.to_owned(),
                text,
            });
        }
        match field("status") {
            "completed" | "failed" | "cancelled" => {
                self.running_tools.remove(id);
            }
            "" => {}
            _ => {
                self.running_tools.insert(id.to_owned());
            }
        }
    }

    pub(crate) fn before_next_message(&mut self) {
        if self.keep_answer() {
            self.unanswered_messages = 0;
        }
        self.unanswered_messages += 1;
    }

    fn keep_answer(&mut self) -> bool {
        self.before_last_tool = None;
        let text = std::mem::take(&mut self.since_last_tool);
        let answer = text.trim();
        let retained: usize = self.answers.iter().map(|kept| kept.text.len()).sum();
        if answer.is_empty()
            || !self.running_tools.is_empty()
            || retained + answer.len() > MAX_RETAINED_BYTES
        {
            return false;
        }
        self.answers.push(Answer {
            text: answer.to_owned(),
            to_one_message: self.unanswered_messages == 1,
        });
        true
    }

    pub(crate) fn final_text(&mut self, text: String) -> String {
        let answers = std::mem::take(self).answers;
        let mut kept: Vec<String> = answers
            .iter()
            .enumerate()
            .map(|(index, answer)| {
                let later: Vec<&str> = answers[index + 1..]
                    .iter()
                    .map(|later| later.text.as_str())
                    .chain(std::iter::once(text.as_str()))
                    .collect();
                not_repeated(answer, &later)
            })
            .filter(|answer| !answer.is_empty())
            .collect();
        if kept.is_empty() {
            return text;
        }
        if !text.trim().is_empty() {
            kept.push(text.trim().to_owned());
        }
        kept.join("\n\n")
    }
}

fn names_reaction(title: &str) -> bool {
    title
        .trim()
        .strip_suffix("react_to_message")
        .is_some_and(|server| {
            !server.contains(char::is_whitespace) && !server.ends_with(char::is_alphanumeric)
        })
}

fn paragraphs(text: &str) -> Vec<String> {
    let mut found = vec![String::new()];
    for line in text.lines() {
        if line.trim().is_empty() {
            found.push(String::new());
        } else if let Some(current) = found.last_mut() {
            if !current.is_empty() {
                current.push('\n');
            }
            current.push_str(line);
        }
    }
    found
        .iter()
        .map(|paragraph| paragraph.trim().to_owned())
        .filter(|paragraph| !paragraph.is_empty())
        .collect()
}

fn not_repeated(answer: &Answer, later_texts: &[&str]) -> String {
    let paragraphs = paragraphs(&answer.text);
    let repeated: Vec<bool> = paragraphs
        .iter()
        .map(|text| later_texts.iter().any(|later| restates(later, text)))
        .collect();
    let last = paragraphs.len().saturating_sub(1);
    paragraphs
        .iter()
        .enumerate()
        .filter(|(index, text)| {
            let leads_in = text.ends_with(':') && repeated.get(index + 1) == Some(&true);
            let only_a_question =
                text.ends_with('?') && text.find(['.', '!', '?']) == Some(text.len() - 1);
            let closes = (answer.to_one_message || only_a_question)
                && *index == last
                && *index > 0
                && repeated[index - 1];
            !repeated[*index] && !leads_in && !closes
        })
        .map(|(_, text)| text.as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn sentences(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    for line in text.lines() {
        let mut rest = without_list_marker(line.trim());
        while !rest.is_empty() {
            let end = rest
                .char_indices()
                .find(|(index, character)| {
                    let after = &rest[index + character.len_utf8()..];
                    matches!(character, '.' | '!' | '?' | ':')
                        && after.starts_with(char::is_whitespace)
                })
                .map_or(rest.len(), |(index, character)| {
                    index + character.len_utf8()
                });
            let plain = rest[..end].to_lowercase().replace(['*', '_', '`', '#'], "");
            let sentence = plain.split_whitespace().collect::<Vec<_>>().join(" ");
            found.push(sentence.trim_end_matches(['.', '!', ':']).to_owned());
            rest = rest[end..].trim_start();
        }
    }
    found.retain(|sentence| !sentence.is_empty());
    found
}

fn without_list_marker(line: &str) -> &str {
    let numbered = line.trim_start_matches(|character: char| character.is_ascii_digit());
    let after = if numbered.len() < line.len() {
        numbered.strip_prefix(['.', ')'])
    } else {
        line.strip_prefix(['-', '*', '•'])
    };
    after
        .filter(|text| text.starts_with(char::is_whitespace))
        .map_or(line, str::trim_start)
}

fn restates(later: &str, earlier: &str) -> bool {
    let (said, wanted) = (sentences(later), sentences(earlier));
    !wanted.is_empty() && said.windows(wanted.len()).any(|part| part == wanted)
}
