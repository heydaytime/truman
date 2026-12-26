use std::sync::{
    Barrier, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use truman::{
    dispatch::{Dispatcher, Options},
    planner::{Candidate, Constraints},
};

#[test]
fn independent_items_use_distinct_lanes_and_keep_their_order() {
    let ids = Mutex::new(std::collections::HashSet::new());
    let mut d = Dispatcher::new(Constraints::default());
    d.register(
        Candidate {
            cpus: 8,
            slots: 8,
            max_parallelism: 8,
            required_memory_mib: 8,
            ms_per_unit: 1.,
            ..Candidate::new("device", "native", true, 24)
        },
        |bytes, ctx| {
            let items: Vec<u32> = serde_json::from_slice(bytes).unwrap();
            ctx.parallel_map(&items, |x| {
                ids.lock().unwrap().insert(std::thread::current().id());
                Ok(x * x)
            })
        },
    )
    .unwrap();
    let options = Options {
        work_units: 7,
        max_parallelism: 7,
        ..Default::default()
    };
    let result = d.run(&[3, 4, 1, 7, 2, 5, 6], options).unwrap();
    assert_eq!(result.plan.parallelism, 3);
    assert_eq!(ids.lock().unwrap().len(), 3);
    assert_eq!(result.value, [9, 16, 1, 49, 4, 25, 36]);
    assert_eq!(d.diagnostics()[0].bytes, 15);
}

#[test]
fn preview_cannot_bypass_real_size_checks_or_supply_a_handler() {
    let mut d = Dispatcher::new(Constraints {
        max_remote_bytes: Some(3),
        ..Default::default()
    });
    let profile = Candidate::new("server", "wasm", false, 10);
    d.register(profile.clone(), |bytes, _| Ok(bytes.to_vec()))
        .unwrap();
    assert!(d.register(profile.clone(), |_, _| unreachable!()).is_err());
    assert!(
        d.refresh(Candidate {
            local: true,
            ..profile.clone()
        })
        .is_err()
    );
    let pin = Options {
        target: Some("server".into()),
        ..Default::default()
    };
    assert!(d.preview(3, pin.clone()).is_ok());
    assert!(
        d.run(&"xx", pin.clone())
            .unwrap_err()
            .contains("maxRemoteBytes")
    );
    assert_eq!(d.run(&"x", pin.clone()).unwrap().value, br#""x""#);
    d.refresh(Candidate {
        available: false,
        ..profile
    })
    .unwrap();
    assert!(d.run(&"x", pin).unwrap_err().contains("unavailable"));
}

#[test]
fn reservations_span_implementations_and_release_on_error() {
    let enter = Barrier::new(2);
    let finish = Barrier::new(2);
    let others = AtomicUsize::new(0);
    let mut d = Dispatcher::new(Constraints::default());
    d.register(Candidate::new("device", "native", true, 64), |_, _| {
        enter.wait();
        finish.wait();
        Err("handler failed".into())
    })
    .unwrap();
    d.register(Candidate::new("device", "wasm", true, 64), |_, _| {
        others.fetch_add(1, Ordering::SeqCst);
        Ok(42)
    })
    .unwrap();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            d.run(
                &42,
                Options {
                    implementation: Some("native".into()),
                    ..Default::default()
                },
            )
        });
        enter.wait();
        let result = d.run(&37, Options::default());
        finish.wait();
        assert!(result.unwrap_err().contains("slots"));
        assert_eq!(worker.join().unwrap().unwrap_err(), "handler failed");
    });
    assert_eq!(others.load(Ordering::SeqCst), 0);
    assert!(d.diagnostics().is_empty());
    assert_eq!(
        d.run(
            &42,
            Options {
                implementation: Some("wasm".into()),
                ..Default::default()
            }
        )
        .unwrap()
        .value,
        42
    );
}

#[test]
fn successful_observations_are_session_local_bounded_and_resettable() {
    let gate = Barrier::new(2);
    let mut d = Dispatcher::new(Constraints::default());
    d.register(Candidate::new("device", "native", true, 64), |bytes, _| {
        if bytes == b"0" {
            gate.wait();
            gate.wait();
        }
        Ok(())
    })
    .unwrap();
    for i in 1..70 {
        d.run(&i, Options::default()).unwrap();
    }
    assert_eq!(d.diagnostics().len(), 5);
    for i in 1..70 {
        d.run(
            &i,
            Options {
                work_units: 1 << (i % 20),
                ..Options::default()
            },
        )
        .unwrap();
    }
    assert_eq!(d.diagnostics().len(), 64);
    assert!(d.preview(1, Options::default()).unwrap().measured);
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| d.run(&0, Options::default()));
        gate.wait();
        d.reset_history();
        gate.wait();
        worker.join().unwrap().unwrap();
    });
    assert!(d.diagnostics().is_empty());
}

#[test]
fn a_frequent_implementation_keeps_the_other_implementations_timings() {
    let mut d = Dispatcher::new(Constraints::default());
    for name in ["fast", "slow"] {
        d.register(Candidate::new("device", name, true, 64), |_, _| Ok(()))
            .unwrap();
    }
    let pin = |name: &str| Options {
        implementation: Some(name.into()),
        ..Options::default()
    };
    for _ in 0..2 {
        d.run(&1, pin("slow")).unwrap();
    }
    for i in 1..100 {
        d.run(&i, pin("fast")).unwrap();
    }
    assert_eq!(d.diagnostics().len(), 7);
    assert!(d.preview(1, pin("slow")).unwrap().measured);
}

#[test]
fn deadline_is_enforced_at_admission_and_after_the_handler() {
    let mut d = Dispatcher::new(Constraints {
        deadline_ms: Some(20.),
        ..Default::default()
    });
    d.register(
        Candidate {
            queue_ms: 21.,
            ..Candidate::new("device", "queued", true, 16)
        },
        |_, _| unreachable!(),
    )
    .unwrap();
    d.register(Candidate::new("device", "available", true, 16), |_, ctx| {
        assert!(ctx.remaining_ms().unwrap() <= 20.);
        std::thread::sleep(std::time::Duration::from_millis(21));
        assert!(ctx.check_deadline().is_err());
        Ok(())
    })
    .unwrap();
    let e = d.run(&42, Options::default()).unwrap_err();
    assert!(e.contains("deadline"));
    assert!(d.diagnostics().is_empty());
}
