// Copies the OCR engine + English model out of node_modules into public/vendor so the
// browser loads everything from our own origin (no third-party CDN sees your users).
import { cpSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');
const out = join(root, 'public', 'vendor');
if (!existsSync(join(nm, 'tesseract.js'))) { console.log('vendor: deps not installed, skipping'); process.exit(0); }
mkdirSync(join(out, 'core'), { recursive: true });
mkdirSync(join(out, 'lang'), { recursive: true });
for (const f of ['tesseract.min.js', 'worker.min.js']) cpSync(join(nm, 'tesseract.js/dist', f), join(out, f));
for (const f of readdirSync(join(nm, 'tesseract.js-core')).filter(f => /^tesseract-core.*\.wasm\.js$/.test(f)))
  cpSync(join(nm, 'tesseract.js-core', f), join(out, 'core', f));
cpSync(join(nm, '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'), join(out, 'lang/eng.traineddata.gz'));
console.log('vendor: OCR assets copied to public/vendor');
