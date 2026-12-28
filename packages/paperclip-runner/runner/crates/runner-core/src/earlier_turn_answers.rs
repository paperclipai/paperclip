use std::collections::BTreeSet;

use serde_json::Value;

const PROGRESS_LINE_MAX_CHARS: usize = 120;
const MAX_RETAINED_BYTES: usize = 128 * 1024;

/// The complete answers a model wrote before it read a further message of the
/// same turn. The chat keeps only the final text of a turn, so that text has to
/// hold them. Text beside a running tool is progress, and so is a short line
/// once the turn has done work, such as "Got it" while a command runs.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct EarlierTurnAnswers {
    answers: Vec<String>,
    since_last_tool: String,
    running_tools: BTreeSet<String>,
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
        if ["title", "text"]
            .iter()
            .any(|name| field(name).contains("react_to_message"))
        {
            return;
        }
        self.worked = true;
        self.since_last_tool.clear();
        let id = field("toolCallId");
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
        let text = std::mem::take(&mut self.since_last_tool);
        let answer = text.trim();
        let retained: usize = self.answers.iter().map(String::len).sum();
        if answer.is_empty()
            || !self.running_tools.is_empty()
            || (self.worked && answer.chars().count() < PROGRESS_LINE_MAX_CHARS)
            || retained + answer.len() > MAX_RETAINED_BYTES
        {
            return;
        }
        self.answers.push(answer.to_owned());
    }

    /// Puts the earlier answers before the final text, unless a later one repeats them.
    pub(crate) fn final_text(&mut self, text: String) -> String {
        let answers = std::mem::take(self).answers;
        let mut kept: Vec<&str> = answers
            .iter()
            .enumerate()
            .filter(|(index, answer)| {
                !answers[index + 1..]
                    .iter()
                    .chain(std::iter::once(&text))
                    .any(|later| restates(later, answer))
            })
            .map(|(_, answer)| answer.as_str())
            .collect();
        if kept.is_empty() {
            return text;
        }
        if !text.trim().is_empty() {
            kept.push(text.trim());
        }
        kept.join("\n\n")
    }
}

fn words(text: &str) -> BTreeSet<String> {
    text.to_lowercase()
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether `later` already says what `earlier` said.
fn restates(later: &str, earlier: &str) -> bool {
    let (said, wanted) = (words(later), words(earlier));
    let repeated = wanted.intersection(&said).count();
    repeated * 5 >= wanted.len() * 4
}
