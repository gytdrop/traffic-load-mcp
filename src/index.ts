#!/usr/bin/env node
import { startStdioServer } from "./server.js";

startStdioServer().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`traffic-load-mcp fatal error: ${message}\n`);
  process.exit(1);
});
