use std::collections::BTreeSet;

use serde_json::Value;

const PROGRESS_LINE_MAX_CHARS: usize = 120;
const MAX_RETAINED_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, PartialEq)]
struct Answer {
    text: String,
    /// The model had read exactly one message that this can answer.
    to_one_message: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct BeforeTool {
    tool_id: String,
    text: String,
    worked: bool,
}

/// The complete answers a model wrote before it read a further message of the
/// same turn. The chat keeps only the final text of a turn, so that text has to
/// hold them. Text beside a running tool is progress, and so is a short line
/// once the turn has done work, such as "Got it" while a command runs.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct EarlierTurnAnswers {
    answers: Vec<Answer>,
    unanswered_messages: usize,
    since_last_tool: String,
    running_tools: BTreeSet<String>,
    seen_tools: BTreeSet<String>,
    reactions: BTreeSet<String>,
    before_last_tool: Option<BeforeTool>,
    worked: bool,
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
            // Grok names the tool only when it ends, so its start looked like work.
            if let Some(before) = self.before_last_tool.take_if(|before| before.tool_id == id) {
                self.worked = before.worked;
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
                worked: self.worked,
            });
        }
        self.worked = true;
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
            || (self.worked && answer.chars().count() < PROGRESS_LINE_MAX_CHARS)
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

    /// Puts the earlier answers before the final text, without what a later one repeats.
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

/// Whether the whole title is the reaction tool's name, with or without its
/// server. A search that only mentions the name is work.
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

/// What of `answer` no later text repeats, without a lead-in or a closing
/// question of a repeated part. In an answer to one message, any last
/// paragraph after a repeated part closes it, such as an offer.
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

fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether `later` already says what `earlier` said. A few words count only
/// as the same phrase.
fn restates(later: &str, earlier: &str) -> bool {
    let (later, earlier) = (words(later), words(earlier));
    let said: BTreeSet<&String> = later.iter().collect();
    let wanted: BTreeSet<&String> = earlier.iter().collect();
    if wanted.len() < 4 {
        return format!(" {} ", later.join(" ")).contains(&format!(" {} ", earlier.join(" ")));
    }
    wanted.intersection(&said).count() * 5 >= wanted.len() * 4
}
