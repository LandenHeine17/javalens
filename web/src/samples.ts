// Lesson library: every file in /samples (Java) and /samples/python shows up in the dropdown automatically.
import type { Lang } from './lang';

const java = import.meta.glob('../../samples/*.java', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const python = import.meta.glob('../../samples/python/*.py', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

export interface Sample {
  name: string;
  code: string;
}

const list = (files: Record<string, string>): Sample[] =>
  Object.entries(files)
    .map(([path, code]) => ({ name: path.split('/').pop()!.replace(/\.(java|py)$/, ''), code }))
    .sort((a, b) => a.name.localeCompare(b.name));

export const samples: Record<Lang, Sample[]> = { java: list(java), python: list(python) };

export const defaultSample = (lang: Lang) => samples[lang].find((s) => s.name === 'Factorial') ?? samples[lang][0];
