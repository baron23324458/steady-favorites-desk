// Sandbox entrypoint (Node 22): copies the bind-by-receipt file to /output.
// The live trading bot runs outside the sandbox: node/bot.mjs.
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('/output', { recursive: true });
copyFileSync('/bot/PREDICTED.json', '/output/PREDICTED.json');
console.log('PREDICTED.json copied to /output/PREDICTED.json');
