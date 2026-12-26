use super::*;

#[test]
fn tied_maxima_and_negative_scores_are_exact() {
    let out = execute(&["cpu", "3", "1", "3"].map(String::from)).unwrap();
    assert_eq!(out["plan"]["implementation"], "cpu");
    assert_eq!(
        out["rankings"],
        json!([[[0, 1032256], [1, 1032256], [2, -1040384]]])
    );
    assert_eq!(top([(9, -1), (4, -1), (5, -1)], 2), vec![(4, -1), (5, -1)]);
}

#[test]
fn uneven_partitions_agree_with_full_sort() {
    let (rows, queries) = vectors(137, 9);
    let mut d = Dispatcher::new(Constraints::default());
    d.register(
        Candidate {
            cpus: 5,
            slots: 5,
            max_parallelism: 5,
            ms_per_unit: 1.0,
            ..Candidate::new("device", "cpu", true, 64)
        },
        |input, ctx| cpu(&rows, input, 11, ctx),
    )
    .unwrap();
    let out = d
        .run_bytes(
            &queries,
            Options {
                work_units: 137 * 9,
                max_parallelism: 5,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(out.plan.parallelism, 5);
    assert_eq!(out.value.len(), 9);
    for (actual, q) in out.value.iter().zip(queries.as_chunks::<DIM>().0) {
        let mut expected: Vec<_> = rows
            .as_chunks::<DIM>()
            .0
            .iter()
            .enumerate()
            .map(|(i, r)| (i, dot(r, q)))
            .collect();
        expected.sort_by_key(|&(i, score)| (Reverse(score), i));
        assert_eq!(actual, &expected[..11]);
    }
}

#[test]
fn no_gpu_auto_is_cpu_and_pins_fail() {
    let (rows, queries) = vectors(12, 5);
    let run = |mode| search(mode, &rows, &queries, 4, Err("no driver".into()));
    let auto = run("auto").unwrap();
    assert_eq!(auto["plan"]["implementation"], "cpu");
    assert_eq!(auto["gpuUnavailable"], "no driver");
    for mode in ["gpu", "verify"] {
        assert_eq!(run(mode).unwrap_err(), "GPU required: no driver");
    }
}

#[test]
fn invalid_workloads_fail_before_allocation() {
    for bad in [
        "unknown",
        "cpu 0",
        "cpu 8 1 9",
        "gpu 1048576 256",
        "auto 1 0",
        "cpu 3 1 1 1",
    ] {
        let args: Vec<_> = bad.split_whitespace().map(String::from).collect();
        assert!(execute(&args).is_err(), "{bad}");
    }
}

#[test]
#[ignore = "requires a real GPU and OpenCL driver"]
fn opencl_matches_every_signed_dot_product_and_ranking() {
    let (rows, queries) = vectors(137, 9);
    let gpu = gpu::discover(137, 9).unwrap();
    let scores = gpu.score(&rows, &queries).unwrap();
    assert_eq!(scores.len(), 137 * 9);
    for (actual, q) in scores
        .as_chunks::<137>()
        .0
        .iter()
        .zip(queries.as_chunks::<DIM>().0)
    {
        for (score, r) in actual.iter().zip(rows.as_chunks::<DIM>().0) {
            assert_eq!(*score, dot(r, q));
        }
    }
    let out = search("verify", &rows, &queries, 11, Ok(gpu)).unwrap();
    assert_eq!(out["verified"], true);
    assert_eq!(out["plan"]["implementation"], "gpu");
    assert_eq!(out["cpuPlan"]["implementation"], "cpu");
}
