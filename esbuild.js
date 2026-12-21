const esbuild = require('esbuild');
const watch = process.argv.includes('--watch');
const common = { bundle: true, platform: 'node', target: 'node18', sourcemap: false, minify: process.argv.includes('--minify'), logLevel: 'info' };
Promise.all([
  esbuild.build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'], format: 'cjs' }),
  esbuild.build({ ...common, entryPoints: ['src/standalone.ts'], outfile: 'dist/standalone.js', format: 'cjs' }),
]).catch(() => process.exit(1));
