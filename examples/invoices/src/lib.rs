//! Flag subsequent invoices with the same normalized vendor, number and exact amount.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Batch {
    pub invoices: Vec<Invoice>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Invoice {
    pub id: String,
    pub vendor: String,
    pub number: String,
    pub cents: u64,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Duplicate {
    pub original: String,
    pub duplicate: String,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub duplicates: Vec<Duplicate>,
    pub total_duplicate_cents: u64,
}

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub fn find_duplicates(batch: Batch) -> Result<Report, String> {
    let mut ids = BTreeSet::new();
    let mut seen = BTreeMap::new();
    let mut duplicates = Vec::new();
    let mut total = 0;
    for invoice in &batch.invoices {
        let vendor = invoice.vendor.trim().to_ascii_lowercase();
        let number = invoice.number.trim();
        if invoice.id.trim().is_empty()
            || vendor.is_empty()
            || number.is_empty()
            || invoice.cents > MAX_SAFE_INTEGER
            || !ids.insert(&invoice.id)
        {
            return Err("expected unique IDs, nonempty fields and safe integer amounts".into());
        }
        let original = seen
            .entry((vendor, number, invoice.cents))
            .or_insert(&invoice.id);
        if *original != &invoice.id {
            total += invoice.cents;
            if total > MAX_SAFE_INTEGER {
                return Err("duplicate total exceeds the safe integer range".into());
            }
            duplicates.push(Duplicate {
                original: (*original).clone(),
                duplicate: invoice.id.clone(),
            });
        }
    }
    Ok(Report {
        duplicates,
        total_duplicate_cents: total,
    })
}

truman_guest::export!(find_duplicates);
