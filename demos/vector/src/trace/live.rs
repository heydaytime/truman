//! A chosen dispatch runs before either timed pin and owns a separate index.
use super::{DIM, K, Rankings, Value, gpu, json, request, routes, shape};
use std::time::Instant;
use truman::compact::{CompactPredictor, Features, Ranking};

pub(super) struct Experiment<'a> {
    name: &'a str,
    model: Option<CompactPredictor>,
    load_ms: f64,
    preparation_ms: f64,
    selected_ms: f64,
    cpu: usize,
    gpu: usize,
}

pub(super) struct Selected {
    pub rankings: Rankings,
    pub measurement: Value,
    pub ranking: Option<Ranking>,
}

impl<'a> Experiment<'a> {
    pub fn parse(args: &'a [String]) -> Result<Option<Self>, String> {
        let (name, model, load_ms) = match args {
            [] => return Ok(None),
            [flag, path] if flag == "--model" => {
                let start = Instant::now();
                let model = CompactPredictor::load(path)?;
                (
                    "compact",
                    Some(model),
                    start.elapsed().as_secs_f64() * 1000.,
                )
            }
            [flag, choice]
                if flag == "--strategy" && matches!(choice.as_str(), "auto" | "cpu" | "gpu") =>
            {
                (choice.as_str(), None, 0.)
            }
            _ => return Err("expected --model FILE or --strategy auto|cpu|gpu".into()),
        };
        Ok(Some(Self {
            name,
            model,
            load_ms,
            preparation_ms: 0.,
            selected_ms: 0.,
            cpu: 0,
            gpu: 0,
        }))
    }

    pub fn run(
        &mut self,
        rows: &[u8],
        input: &[u8],
        gpu: &gpu::Gpu,
        slots: Option<u32>,
        warm: bool,
    ) -> Result<Selected, String> {
        let queries = input.len() / DIM;
        let index = gpu::Index::new(gpu, rows, queries, K);
        let (dispatch, mut profiles) = routes(rows, queries, gpu, &index, slots)?;
        let mut options = request(rows.len() / DIM, input, &profiles[0]);
        if warm {
            // Give every policy the same prepared-index starting state, independent
            // of its previous choice. Zero queries have a known all-tied ranking.
            let mut prep = options.clone();
            prep.implementation = Some("gpu".into());
            let result = dispatch.run_bytes(&vec![0; input.len()], prep)?;
            if result.value != vec![(0..K).map(|i| (i, 0)).collect::<Vec<_>>(); queries] {
                return Err("prepared GPU index returned incorrect tied rankings".into());
            }
            self.preparation_ms += result.elapsed_ms;
            dispatch.reset_history();
            profiles[1].warm = true;
            dispatch.refresh(profiles[1].clone())?;
        }
        let mut ranking = None;
        let out = if let Some(model) = &self.model {
            dispatch.run_bytes_with_selector(input, options, |offered| {
                let features = Features {
                    batch: Some(shape(offered.options, offered.bytes)?),
                    machine: None,
                };
                let ranked = model.rank(offered, features)?;
                let index = ranked.index;
                ranking = Some(ranked);
                Ok(index)
            })?
        } else {
            if self.name != "auto" {
                options.implementation = Some(self.name.to_owned());
            }
            dispatch.run_bytes(input, options)?
        };
        let plan = out.plan;
        if plan.measured || !plan.local {
            return Err("expected a local dispatch without history".into());
        }
        match plan.implementation.as_str() {
            "cpu" => self.cpu += 1,
            "gpu" => self.gpu += 1,
            _ => return Err("unexpected executor".into()),
        }
        self.selected_ms += out.elapsed_ms;
        Ok(Selected {
            rankings: out.value,
            ranking,
            measurement: json!({
                "target": plan.target, "implementation": plan.implementation,
                "parallelism": plan.parallelism, "elapsedMs": out.elapsed_ms,
                "status": "ok", "sentBytes": 0,
            }),
        })
    }

    pub fn summary(&self) -> Value {
        json!({
            "policy": self.name, "modelLoadMs": self.load_ms,
            "preparationMs": self.preparation_ms, "selectedMs": self.selected_ms,
            "cpu": self.cpu, "gpu": self.gpu,
        })
    }
}
