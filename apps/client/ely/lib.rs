//! NSH discovers the official ely/shadcn module through this crate's Cargo dependencies.
//! Keep the local module separate so ELY registers exactly once.
use nsh_core::prelude::*;

#[native_module("yuki/ui")]
fn native(_registry: &mut Registry) {}
