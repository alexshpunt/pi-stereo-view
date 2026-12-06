#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";

// The matrix checks the idle composer, not the phase of its caret timer.
// Suppress initial editor focus in the staged fixture only.
const view = process.argv[2];
const original = readFileSync(view, "utf8");
const site = "})) this.composer?.input.focus();";
if (original.split(site).length !== 2) throw new Error("Cannot locate the installed composer autofocus.");
writeFileSync(view, original.replace(site, "})) this.composer?.input.blur();"));
