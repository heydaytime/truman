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

#[test]
fn selector_receives_only_admitted_choices_for_the_actual_payload() {
    let mut d = Dispatcher::new(Constraints {
        max_remote_bytes: Some(3),
        ..Default::default()
    });
    d.register(
        Candidate::new("device", "cpu", true, 64),
        |_, _| unreachable!(),
    )
    .unwrap();
    d.register(
        Candidate {
            capabilities: vec!["internal-capability".into()],
            ..Candidate::new("server", "cpu", false, 64)
        },
        |bytes, _| Ok(bytes.to_vec()),
    )
    .unwrap();
    d.register(
        Candidate {
            available: false,
            ..Candidate::new("device", "gpu", true, 64)
        },
        |_, _| unreachable!(),
    )
    .unwrap();
    let preview = d.preview_choices(3, Options::default()).unwrap();
    assert_eq!(preview.selected, d.preview(3, Options::default()).unwrap());
    assert_eq!(preview.options.len(), 2);
    let result = d
        .run_with_selector(&"x", Options::default(), |offered| {
            assert_eq!(offered.bytes, 3);
            assert_eq!(offered.work_units, 1);
            assert_eq!(offered.options.len(), 2);
            assert_eq!(offered.resources.len(), 2);
            for (p, r) in offered.options.iter().zip(&offered.resources) {
                assert_eq!(p.target, r.target);
                assert_eq!(p.implementation, r.implementation);
                assert!(p.rejected.is_empty() && r.available);
                assert!(r.capabilities.is_empty());
            }
            Ok(1)
        })
        .unwrap();
    assert_eq!(result.value, br#""x""#);
    assert_eq!(result.plan.target, "server");
    assert_eq!(result.plan.rejected, preview.selected.rejected);
    assert!(result.plan.reason.contains("selector"));
    let pinned = Options {
        required_capabilities: vec!["internal-capability".into()],
        ..Options::default()
    };
    d.run_with_selector(&"x", pinned, |offered| {
        assert_eq!(offered.options.len(), 1);
        assert_eq!(offered.options[0].target, "server");
        assert!(offered.resources[0].capabilities.is_empty());
        Ok(0)
    })
    .unwrap();

    let err = d
        .run_with_selector(&"xx", Options::default(), |offered| {
            assert_eq!(offered.options.len(), 1);
            assert_eq!(offered.options[0].target, "device");
            Ok(1)
        })
        .unwrap_err();
    assert!(err.contains("invalid selector index"));
    let err = d
        .run_bytes_with_selector(
            b"xx",
            Options {
                target: Some("device".into()),
                ..Default::default()
            },
            |offered| {
                assert_eq!(offered.options.len(), 1);
                Ok(usize::MAX)
            },
        )
        .unwrap_err();
    assert!(err.contains("invalid selector index"));
}

#[test]
fn selector_can_refresh_resources_without_holding_the_lock_or_changing_identity() {
    let mut d = Dispatcher::new(Constraints::default());
    let mut cpu = Candidate::new("studio", "cpu", true, 8);
    let mut gpu = Candidate::new("studio", "gpu", true, 8);
    cpu.base_ms = 1.;
    gpu.base_ms = 2.;
    d.register(cpu, |_, _| unreachable!()).unwrap();
    d.register(gpu.clone(), |_, ctx| Ok(ctx.plan.estimated_ms))
        .unwrap();
    let result = d
        .run_bytes_with_selector(b"x", Options::default(), |offered| {
            assert_eq!(offered.options[1].implementation, "gpu");
            gpu.base_ms = 0.5;
            d.refresh(gpu.clone())?;
            assert_eq!(d.preview(1, Options::default())?.implementation, "gpu");
            Ok(1)
        })
        .unwrap();
    assert_eq!(result.plan.implementation, "gpu");
    assert_eq!(result.value, 0.5);
    assert_eq!(d.diagnostics()[0].implementation, "gpu");
    let stale = d
        .run_with_selector(&0, Options::default(), |offered| {
            assert_eq!(offered.options[0].implementation, "gpu");
            gpu.available = false;
            d.refresh(gpu)?;
            Ok(0)
        })
        .unwrap_err();
    assert!(stale.contains("no longer eligible"));
    assert_eq!(d.diagnostics().len(), 1);
}

#[test]
fn selector_cannot_reserve_stale_lanes_or_replace_a_cost_winner() {
    let mut d = Dispatcher::<()>::new(Constraints::default());
    let mut a = Candidate {
        ms_per_unit: 1.,
        max_parallelism: 2,
        slots: 2,
        cpus: 2,
        ..Candidate::new("a", "cpu", true, 8)
    };
    d.register(a.clone(), |_, _| unreachable!()).unwrap();
    d.register(
        Candidate {
            cost_micros: 5.,
            ..Candidate::new("b", "cpu", true, 8)
        },
        |_, _| unreachable!(),
    )
    .unwrap();
    let opts = Options {
        work_units: 2,
        max_parallelism: 2,
        ..Default::default()
    };
    let stale = d
        .run_with_selector(&0, opts, |offered| {
            assert_eq!(offered.options[1].parallelism, 2);
            a.slots = 1;
            d.refresh(a.clone())?;
            Ok(1)
        })
        .unwrap_err();
    assert!(stale.contains("no longer eligible"));

    let cost = Options {
        objective: truman::planner::Objective::Cost,
        ..Default::default()
    };
    let stale = d
        .run_with_selector(&0, cost, |offered| {
            assert_eq!(offered.options.len(), 1);
            assert_eq!(offered.options[0].target, "a");
            a.cost_micros = 10.;
            d.refresh(a)?;
            Ok(0)
        })
        .unwrap_err();
    assert!(stale.contains("no longer eligible"));
    assert!(d.diagnostics().is_empty());
}

#[test]
fn competing_reservation_during_ranking_cannot_be_overbooked_or_rerouted() {
    use std::{sync::mpsc::channel, time::Duration};
    let (acquired, entered) = channel();
    let (release, released) = channel();
    let released = Mutex::new(released);
    let timeout = Duration::from_secs(5);
    let mut d = Dispatcher::new(Constraints::default());
    d.register(Candidate::new("a", "cpu", true, 8), |bytes, _| {
        assert_eq!(bytes, b"worker");
        acquired.send(()).unwrap();
        released.lock().unwrap().recv_timeout(timeout).unwrap();
        Ok(())
    })
    .unwrap();
    d.register(Candidate::new("b", "cpu", true, 8), |_, _| unreachable!())
        .unwrap();
    std::thread::scope(|scope| {
        let outcome = d.run_bytes_with_selector(b"job", Options::default(), |offered| {
            assert_eq!(offered.options[0].target, "a");
            scope.spawn(|| d.run_bytes(b"worker", Options::default()).unwrap());
            entered.recv_timeout(timeout).unwrap();
            Ok(0)
        });
        release.send(()).unwrap();
        assert!(outcome.unwrap_err().contains("no longer eligible"));
    });
    assert_eq!(d.diagnostics().len(), 1);
    assert_eq!(d.preview(3, Options::default()).unwrap().target, "a");
}

#[test]
fn selector_latency_errors_and_failed_handlers_never_trigger_replay() {
    let called = AtomicUsize::new(0);
    let mut d = Dispatcher::<()>::new(Constraints {
        deadline_ms: Some(50.),
        ..Default::default()
    });
    for target in ["a", "b"] {
        d.register(Candidate::new(target, "cpu", true, 8), |_, _| {
            called.fetch_add(1, Ordering::SeqCst);
            Err("failed handler".into())
        })
        .unwrap();
    }
    let denied = d.run_with_selector(&1, Options::default(), |_| Err("bad ranking".into()));
    assert_eq!(denied.unwrap_err(), "bad ranking");
    let slow = d.run_with_selector(&1, Options::default(), |_| {
        std::thread::sleep(std::time::Duration::from_millis(55));
        Ok(0)
    });
    assert!(slow.unwrap_err().contains("deadline"));
    assert_eq!(called.load(Ordering::SeqCst), 0);
    let failed = d.run_with_selector(&1, Options::default(), |_| Ok(1));
    assert_eq!(failed.unwrap_err(), "failed handler");
    assert_eq!(called.load(Ordering::SeqCst), 1);
    assert!(d.diagnostics().is_empty());
    assert_eq!(
        d.preview_choices(1, Options::default())
            .unwrap()
            .options
            .len(),
        2
    );
}

#[test]
fn selector_resources_exclude_active_reservations() {
    use std::{sync::mpsc::channel, time::Duration};

    let (entered, ready) = channel();
    let (release, end) = channel();
    let end = Mutex::new(end);
    let mut d = Dispatcher::new(Constraints::default());
    let gpu = Candidate {
        slots: 4,
        cpus: 8,
        gpus: 2,
        required_cpus: 2,
        required_gpus: 1,
        required_memory_mib: 12,
        ..Candidate::new("studio", "gpu", true, 192)
    };
    let timeout = Duration::from_secs(5);
    d.register(gpu, move |input, _| {
        if input == b"hold" {
            entered.send(()).unwrap();
            end.lock().unwrap().recv_timeout(timeout).unwrap();
        }
        Ok(())
    })
    .unwrap();
    std::thread::scope(|s| {
        let task = s.spawn(|| d.run_bytes(b"hold", Options::default()));
        ready.recv_timeout(timeout).unwrap();
        let mut observed = None;
        let second = d.run_bytes_with_selector(b"other", Options::default(), |offered| {
            let r = offered.resources[0];
            observed = Some((r.slots, r.cpus, r.gpus, r.memory_mib));
            Ok(0)
        });
        release.send(()).unwrap();
        task.join().unwrap().unwrap();
        second.unwrap();
        assert_eq!(observed, Some((3, 6, 1, 180)));
    });
}
