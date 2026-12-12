// Genera nomi.json: il nome di ogni Pokémon in italiano, giapponese, coreano e cinese (tradizionale e semplificato),
// per cercare le carte delle altre lingue scrivendo il nome italiano.
// Fonte: dati di PokeAPI (pokemon_species_names.csv). Uso: node scripts/nomi.mjs
import { writeFileSync } from 'node:fs';
const SRC = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/pokemon_species_names.csv';
const COLS = { 8: 0, 11: 1, 3: 2, 4: 3, 12: 4 }; // it, ja, ko, zh-tw, zh-cn
const csv = await (await fetch(SRC)).text();
const rows = {};
for (const line of csv.split('\n').slice(1)) {
  const m = line.match(/^(\d+),(\d+),([^,]*),/);
  if (!m || !(m[2] in COLS)) continue;
  (rows[m[1]] ||= ['', '', '', '', ''])[COLS[m[2]]] = m[3].trim();
}
const out = Object.keys(rows).map(Number).sort((a, b) => a - b).map((id) => rows[id]).filter((r) => r[0]);
writeFileSync(new URL('../nomi.json', import.meta.url), JSON.stringify(out));
console.log(out.length, 'Pokémon');
