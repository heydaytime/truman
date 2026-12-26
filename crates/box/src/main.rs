use anyhow::{Context, Result, bail, ensure};
use std::io::{self, Read, Write};
use truman_box::{Limits, TrumanBox, Workspace};

const USAGE: &str = "usage: truman-box <db-path> <command>
  run                           execute JavaScript from stdin
  write <file> | read <file>    stdin or stdout, raw bytes
  remove <path> | list
  snapshot <name> | snapshots | restore <name> | discard <name>
  export [name] | import <expected-revision>
  fork <destination-db> [name] | destroy";

fn input(max: usize) -> Result<Vec<u8>> {
    let mut data = vec![];
    io::stdin()
        .lock()
        .take(max as u64 + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() <= max, "input exceeds {max} bytes");
    Ok(data)
}

fn print_json(value: impl serde::Serialize) -> Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &value)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn main() -> Result<()> {
    let arguments: Vec<_> = std::env::args().skip(1).collect();
    let args: Vec<_> = arguments.iter().map(String::as_str).collect();
    if matches!(args.as_slice(), ["--help"] | ["-h"]) {
        println!("{USAGE}");
        return Ok(());
    }
    let [path, command @ ..] = args.as_slice() else {
        bail!(USAGE)
    };
    match command {
        ["run"] => {
            let script = String::from_utf8(input(1024 * 1024)?).context("script must be UTF-8")?;
            let mut computer = TrumanBox::open(path)?;
            print_json(computer.run(&script, Limits::default())?)
        }
        ["write", file] => {
            let mut ws = Workspace::open(path)?;
            print_json(ws.write(file, input(ws.limits().max_bytes)?)?)
        }
        ["read", file] => {
            let mut out = io::stdout().lock();
            out.write_all(&Workspace::open(path)?.read(file)?)?;
            out.flush()?;
            Ok(())
        }
        ["remove", file] => print_json(Workspace::open(path)?.remove(file)?),
        ["list"] => print_json(Workspace::open(path)?.list()?),
        ["snapshot", name] => print_json(Workspace::open(path)?.save(name)?),
        ["snapshots"] => print_json(Workspace::open(path)?.snapshots()?),
        ["restore", name] => print_json(Workspace::open(path)?.restore(name)?),
        ["discard", name] => print_json(Workspace::open(path)?.discard(name)?),
        ["export"] | ["export", _] => {
            print_json(Workspace::open(path)?.export_snapshot(command.get(1).copied())?)
        }
        ["import", revision] => {
            let rev = revision
                .parse()
                .context("expected a nonnegative revision from list")?;
            let snapshot = serde_json::from_slice(&input(32 * 1024 * 1024)?)?;
            print_json(Workspace::open(path)?.import_snapshot(&snapshot, rev)?)
        }
        ["fork", dest] | ["fork", dest, _] => {
            ensure!(path != dest, "fork into a different workspace");
            print_json(
                Workspace::open(path)?
                    .fork(&mut Workspace::open(dest)?, command.get(2).copied())?,
            )
        }
        ["destroy"] => print_json(Workspace::open(path)?.destroy()?),
        _ => bail!(USAGE),
    }
}
