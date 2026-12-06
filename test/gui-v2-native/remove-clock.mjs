#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";

const installedClock = process.argv[2];
const original = readFileSync(installedClock, "utf8");
const normal = "return render.slot(height, sizingInk, render.pill({ digits, approximate }, -CLOCK_OUTSET));";
if (original.split(normal).length !== 2) throw new Error("Cannot locate the installed Activity timestamp.");
writeFileSync(installedClock, original.replace(normal, "return render.slot(height, sizingInk);"));
