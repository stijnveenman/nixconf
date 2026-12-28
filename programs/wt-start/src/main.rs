mod args;
mod start;

use args::Options;
use clap::Parser;
use std::process::exit;

fn main() {
    let argv = std::iter::once("wt start".to_string()).chain(std::env::args().skip(1));
    let options = Options::parse_from(argv);
    if let Err(e) = start::start(options) {
        eprintln!("wt start: {e}");
        exit(1);
    }
}
