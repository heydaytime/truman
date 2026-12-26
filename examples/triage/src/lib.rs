//! Inspect complete JSONL records locally. Only fixed-width counts are used for analysis.
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub enum Task {
    Scan(String),
    Windows(Vec<[u32; 2]>),
}

#[derive(Deserialize)]
struct Event {
    status: String,
    #[serde(default)]
    usage: Usage,
}

#[derive(Default, Deserialize)]
struct Usage {
    input_tokens: Option<u32>,
    output_tokens: Option<u32>,
    prompt_tokens: Option<u32>,
    completion_tokens: Option<u32>,
    total_tokens: Option<u32>,
}

impl Usage {
    fn total(self) -> u64 {
        if let Some(total) = self.total_tokens {
            return u64::from(total);
        }
        u64::from(self.input_tokens.or(self.prompt_tokens).unwrap_or_default())
            + u64::from(
                self.output_tokens
                    .or(self.completion_tokens)
                    .unwrap_or_default(),
            )
    }
}

#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub runs: u32,
    pub failures: u32,
    pub tokens: u64,
    pub failed_tokens: u64,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shift {
    pub after: u32,
    pub before: [u32; 2],
    pub since: [u32; 2],
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(untagged)]
pub enum Report {
    Counts(Counts),
    Analysis { shift: Option<Shift> },
}

fn scan(text: &str) -> Result<Counts, String> {
    let mut counts = Counts::default();
    for (index, line) in text.lines().enumerate() {
        if counts.runs >= 100 {
            return Err("expected at most 100 events per block".into());
        }
        let event: Event = serde_json::from_str(line)
            .map_err(|_| format!("invalid event at line {}", index + 1))?;
        let failed = match event.status.as_str() {
            "ok" | "success" | "completed" => false,
            "error" | "failed" | "timeout" | "cancelled" | "incomplete" => true,
            _ => return Err(format!("unknown status at line {}", index + 1)),
        };
        let tokens = event.usage.total();
        counts.tokens += tokens;
        counts.runs += 1;
        if failed {
            counts.failures += 1;
            counts.failed_tokens += tokens;
        }
    }
    if counts.runs == 0 {
        return Err("empty event block".into());
    }
    Ok(counts)
}

// Maximize the reduction in squared error of a two-rate fit over a single rate.
// Only report increases of at least five percentage points, with at least
// two full windows on each side. This is a descriptive split, not a causal test.
fn change(windows: &[[u32; 2]]) -> Result<Option<Shift>, String> {
    if windows.is_empty() || windows.len() > 1000 {
        return Err("expected 1 to 1000 windows".into());
    }
    let (mut runs, mut failures) = (0, 0);
    for (i, &[n, f]) in windows.iter().enumerate() {
        if !(1..=100).contains(&n) || f > n || (n != 100 && i + 1 < windows.len()) {
            return Err("expected [runs, failures] in blocks of 100 except the last".into());
        }
        runs += n;
        failures += f;
    }
    let (mut left, mut bad) = (0, 0);
    let mut best = None;
    let mut score = 0.0;
    for &[n, f] in windows {
        left += n;
        bad += f;
        let right = runs - left;
        let later = failures - bad;
        if left < 200 || right < 200 {
            continue;
        }
        let diff = i64::from(later) * i64::from(left) - i64::from(bad) * i64::from(right);
        let weight = i64::from(left) * i64::from(right);
        if diff * 20 < weight {
            continue;
        }
        let gain = (diff as f64).powi(2) / weight as f64;
        if gain > score {
            score = gain;
            best = Some(Shift {
                after: left,
                before: [left, bad],
                since: [right, later],
            });
        }
    }
    Ok(best)
}

pub fn triage(task: Task) -> Result<Report, String> {
    match task {
        Task::Scan(lines) => scan(&lines).map(Report::Counts),
        Task::Windows(blocks) => Ok(Report::Analysis {
            shift: change(&blocks)?,
        }),
    }
}

truman_guest::export!(triage);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_returns_only_counts() {
        let rows = r#"{"status":"completed","input":"customer@example.com","usage":{"prompt_tokens":20,"completion_tokens":2}}
{"status":"failed","error":"private","usage":{"input_tokens":34,"output_tokens":3}}
{"status":"timeout","usage":{"total_tokens":8,"input_tokens":5}}"#;
        let out = execute(&serde_json::to_vec(&serde_json::json!({"scan": rows})).unwrap());
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&out).unwrap(),
            serde_json::json!({"ok":{"runs":3,"failures":2,"tokens":67,"failedTokens":45}})
        );
    }

    #[test]
    fn reject_invalid_input_without_echoing_data() {
        for bad in [
            "",
            "private",
            r#"{"status":"private"}"#,
            r#"{"status":"ok","usage":{"input_tokens":-1}}"#,
        ] {
            assert!(!scan(bad).unwrap_err().contains("private"));
        }
        assert!(scan(&"{\"status\":\"ok\"}\n".repeat(101)).is_err());
        assert!(change(&[[100, 101]]).is_err());
        assert!(change(&[[50, 1], [100, 5]]).is_err());
        assert!(change(&[[100, 1]; 1001]).is_err());
    }

    #[test]
    fn identifies_sustained_increase_including_partial_tail() {
        let mut data = vec![[100, 2]; 30];
        data.extend(vec![[100, 20]; 18]);
        data.push([20, 4]);
        assert_eq!(
            change(&data).unwrap(),
            Some(Shift {
                after: 3000,
                before: [3000, 60],
                since: [1820, 364]
            })
        );
        assert_eq!(
            change(&[[100, 1], [100, 1], [100, 6], [100, 6]])
                .unwrap()
                .unwrap()
                .after,
            200
        );
        assert!(change(&[[100, 100]; 1000]).unwrap().is_none());
        assert!(
            change(&[[100, 10], [100, 10], [100, 11], [100, 12]])
                .unwrap()
                .is_none()
        );
        assert!(change(&[[100, 0], [100, 100]]).unwrap().is_none());
        assert!(
            change(&[[100, 50], [100, 50], [100, 0], [100, 0]])
                .unwrap()
                .is_none()
        );
    }
}
