//! A clock is shared by all live stores that need interrupts. The worker owns
//! neither its JoinHandle nor a Truman Engine, so the last owner can join it.
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

#[derive(Default)]
struct State {
    active: AtomicUsize,
    stopped: AtomicBool,
}

pub(super) struct Clock {
    state: Arc<State>,
    worker: Option<JoinHandle<()>>,
}

impl Clock {
    pub fn start(engine: wasmtime::Engine) -> std::io::Result<Arc<Self>> {
        let state = Arc::new(State::default());
        let ticks = state.clone();
        let worker = thread::Builder::new()
            .name("truman-deadlines".into())
            .spawn(move || {
                while !ticks.stopped.load(Ordering::Acquire) {
                    if ticks.active.load(Ordering::Acquire) == 0 {
                        // unpark deposits a token even if the thread hasn't
                        // reached park yet. Always recheck after waking.
                        thread::park();
                    } else {
                        thread::park_timeout(Duration::from_millis(2));
                        if ticks.active.load(Ordering::Acquire) != 0 {
                            engine.increment_epoch();
                        }
                    }
                }
            })?;
        Ok(Arc::new(Self {
            state,
            worker: Some(worker),
        }))
    }

    pub fn acquire(self: &Arc<Self>) -> Lease {
        if self.state.active.fetch_add(1, Ordering::AcqRel) == 0 {
            self.worker.as_ref().unwrap().thread().unpark();
        }
        Lease(self.clone())
    }
}

impl Drop for Clock {
    fn drop(&mut self) {
        self.state.stopped.store(true, Ordering::Release);
        let worker = self.worker.take().unwrap();
        worker.thread().unpark();
        worker.join().expect("deadline clock failed");
    }
}

pub(super) struct Lease(Arc<Clock>);

impl Drop for Lease {
    fn drop(&mut self) {
        self.0.state.active.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Engine, Limits};
    use wasmtime::Store;

    #[test]
    fn stores_own_their_leases_and_the_last_owner_joins_the_clock() -> anyhow::Result<()> {
        let engine = Engine::new()?;
        let mut first = Store::new(engine.metered_runtime(), ());
        let mut second = Store::new(engine.metered_runtime(), ());
        assert!(engine.0.clock.get().is_none());
        for store in [&mut first, &mut second] {
            engine.watch_deadline(store, |_| Ok(()))?;
        }
        let state = &engine.0.clock.get().unwrap().as_ref().unwrap().state;
        assert_eq!(state.active.load(Ordering::Acquire), 2);
        let weak = Arc::downgrade(state);
        drop(first);
        assert_eq!(state.active.load(Ordering::Acquire), 1);
        drop(engine);
        assert_eq!(weak.upgrade().unwrap().active.load(Ordering::Acquire), 1);
        drop(second);
        assert!(weak.upgrade().is_none());
        Ok(())
    }

    #[test]
    fn idle_runtime_stops_advancing_epochs_and_releases_the_parked_worker() -> anyhow::Result<()> {
        let engine = Engine::new()?;
        let task = engine.compile(&wat::parse_str(include_str!("../tests/echo.wat"))?)?;
        let mut probe = task.instantiate(&Limits::default())?;
        assert!(engine.0.clock.get().is_none());
        let mut active = Store::new(engine.metered_runtime(), ());
        engine.watch_deadline(&mut active, |_| Ok(()))?;
        drop(active);
        let clock = engine.0.clock.get().unwrap().as_ref().unwrap();
        assert_eq!(clock.state.active.load(Ordering::Acquire), 0);
        let weak = Arc::downgrade(&clock.state);
        // Allow any already-issued tick to finish, then observe an unarmed
        // Wasmtime store. A single extra epoch would make this call trap.
        thread::sleep(Duration::from_millis(10));
        probe.store.set_epoch_deadline(1);
        thread::sleep(Duration::from_millis(15));
        probe.alloc.call(&mut probe.store, 0)?;
        engine.metered_runtime().increment_epoch();
        assert!(probe.alloc.call(&mut probe.store, 0).is_err());
        drop(probe);
        drop(task);
        drop(engine);
        assert!(weak.upgrade().is_none());
        Ok(())
    }
}
