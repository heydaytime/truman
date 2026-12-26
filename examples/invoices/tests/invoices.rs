use invoices::{Batch, Invoice, find_duplicates};

fn invoice(id: &str, vendor: &str, number: &str, cents: u64) -> Invoice {
    Invoice {
        id: id.into(),
        vendor: vendor.into(),
        number: number.into(),
        cents,
    }
}

#[test]
fn compare_to_first_occurrence_keep_amount_and_number_distinct() {
    let report = find_duplicates(Batch {
        invoices: vec![
            invoice("1", "ACME", " 001 ", 300),
            invoice("2", "acme ", "001", 300),
            invoice("3", "Acme", "001", 301),
            invoice("4", "Acme", "1", 300),
            invoice("5", "Acme", "001", 300),
        ],
    })
    .unwrap();
    assert_eq!(report.total_duplicate_cents, 600);
    assert_eq!(report.duplicates.len(), 2);
    assert_eq!(report.duplicates[0].duplicate, "2");
    assert_eq!(report.duplicates[1].duplicate, "5");
    assert!(report.duplicates.iter().all(|d| d.original == "1"));
}

#[test]
fn invalid_ids_and_javascript_rounding_fail_loudly() {
    for invoices in [
        vec![invoice("1", "A", "1", 1), invoice("1", "A", "2", 1)],
        vec![invoice("1", "A", "1", 1 << 53)],
        vec![
            invoice("1", "A", "1", 1 << 52),
            invoice("2", "A", "1", 1 << 52),
            invoice("3", "A", "1", 1 << 52),
        ],
    ] {
        assert!(find_duplicates(Batch { invoices }).is_err());
    }
}
