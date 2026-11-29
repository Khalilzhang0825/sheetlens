#!/usr/bin/env node
import { runCli } from "./runner.js";

const outcome = await runCli(process.argv.slice(2));
process.exitCode = outcome.exitCode;
