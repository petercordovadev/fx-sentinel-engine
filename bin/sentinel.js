#!/usr/bin/env node
/**
 * @fileoverview Binario CLI ejecutable `fx-sentinel`.
 */

import { runCli } from '../src/interfaces/cli/CliRunner.js';

const exitCode = await runCli(process.argv.slice(2));
process.exit(exitCode);
