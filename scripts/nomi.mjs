// Genera nomi.json: il nome di ogni Pokémon in italiano, giapponese, coreano e cinese (tradizionale e semplificato),
// per cercare le carte delle altre lingue scrivendo il nome italiano.
// Fonte: dati di PokeAPI (pokemon_species_names.csv). Uso: node scripts/nomi.mjs [cartella]
// Gira ogni giorno con la raccolta prezzi: quando escono nuovi Pokémon il file si aggiorna da solo.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const SRC = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/pokemon_species_names.csv';
const COLS = { 8: 0, 11: 1, 3: 2, 4: 3, 12: 4 }; // it, ja, ko, zh-tw, zh-cn
const r = await fetch(SRC);
if (!r.ok) throw new Error('PokeAPI: HTTP ' + r.status);
const csv = await r.text();
const rows = {};
for (const line of csv.split('\n').slice(1)) {
  const m = line.match(/^(\d+),(\d+),([^,]*),/);
  if (!m || !(m[2] in COLS)) continue;
  (rows[m[1]] ||= ['', '', '', '', ''])[COLS[m[2]]] = m[3].trim();
}
const out = Object.keys(rows).map(Number).sort((a, b) => a - b).map((id) => rows[id]).filter((r) => r[0]);
if (out.length < 1000) throw new Error('Troppo pochi nomi: ' + out.length + ' (tengo il file precedente)');
writeFileSync(join(process.argv[2] || new URL('..', import.meta.url).pathname, 'nomi.json'), JSON.stringify(out));
console.log(out.length, 'Pokémon');
