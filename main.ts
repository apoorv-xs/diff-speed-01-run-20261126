import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

setFlagsFromString('--no-incremental-marking');

const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as {
  run: (input: { old: string; new: string }) => string;
};

const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(inDir, 'cases.json'), 'utf8')) as {
  id: string;
  input: { old: string; new: string };
}[];

const results = new Array<string>(cases.length);
for (let i = 0; i < cases.length; i++) {
  results[i] = run(cases[i]!.input);
}

writeFileSync(join(outDir, 'answers.json'), JSON.stringify(results));
