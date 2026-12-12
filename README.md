# Le mie carte

Web app offline per catalogare le carte Pokémon TCG (italiano, giapponese, cinese tradizionale e semplificato, coreano).

- La collezione resta solo sul telefono (IndexedDB) e non viene inviata da nessuna parte.
- Catalogo e immagini da [TCGdex](https://tcgdex.dev/); se manca un'immagine l'app prova le cartelle alternative di TCGdex e le altre lingue (inglese per l'italiano, giapponese per coreano e cinese), poi la stessa carta in italiano per le asiatiche o la carta originale per le ristampe.
- Wishlist: dalla scheda di una carta tocca "☆ Aggiungi alla wishlist"; quando segni la prima copia la carta esce da sola dalla wishlist.
- Varianti (normale, reverse, Poké Ball, Master Ball, holo, 1ª edizione…) con le copie di ciascuna, lette dalla scheda della carta su TCGdex.
- Prezzi: tendenza di Cardmarket (in euro) per ogni variante, costo per completare un'espansione e per la wishlist, valore della collezione. Per l'italiano il prezzo è quello di tutte le lingue; per cinese e coreano è una stima dalla versione giapponese.
- Storico: ogni giorno GitHub Actions (`.github/workflows/prezzi.yml`, script `scripts/prezzi.mjs`) scarica il listino pubblico di Cardmarket e salva il prezzo di tutte le carte Pokémon singole nel ramo `prezzi`. L'app lo legge per i grafici di ogni carta e della collezione; nei giorni non coperti usa quello che ha salvato sul telefono.
- Rarità in tutte le lingue (Catalogo → "Per rarità", oppure dentro un'espansione): ogni carta conta una volta sola in qualsiasi lingua. La stessa carta in italiano e giapponese è riconosciuta da Pokémon, illustratore e PS (o tipo e illustratore per Allenatori ed Energie). Il valore delle mancanti usa il prezzo più basso tra le lingue, con la bandiera.
- Wishlist con le lingue accettate: per ognuna l'app trova la stessa carta e ne mostra il prezzo; prenderla in una qualsiasi di quelle lingue la toglie dalla wishlist.
- Full art riconosciute dalla rarità, con correzioni a mano: restano sul telefono e con "Salva nell'app" vanno (tramite una issue GitHub e `.github/workflows/fullart.yml`) nel file `fullart.json` del ramo `correzioni`, valido per tutti i telefoni. Nel catalogo si possono correggere più carte insieme.
- Copie gradate: casa di gradazione, voto, certificato e valore (che sostituisce il prezzo Cardmarket nel valore della collezione).
- Espansioni in ordine di uscita, dalla più recente: le date sono raccolte ogni giorno (`scripts/uscite.mjs`) nel file `uscite.json` del ramo `prezzi`.
- Foto delle carte giapponesi, coreane e cinesi che TCGdex non ha: ogni giorno `scripts/foto.mjs` cerca la stessa carta in italiano o inglese (stesso Pokémon, PS e illustratore; per gli Allenatori il nome si ricava confrontando le stampe dello stesso illustratore), controlla che il file esista e scrive `foto.json` nel ramo `prezzi` (per le cinesi il Pokémon si ricava dal nome, con `nomi.json`).
- Prezzi delle carte che TCGdex non collega a Cardmarket (es. Torchic ☆, Shiny Vault): ogni giorno `scripts/cardmarket.mjs` le cerca nell'elenco ufficiale dei prodotti Cardmarket (stessa espansione, stesso nome e stessi attacchi, un solo prodotto possibile e non già usato da un'altra carta) e scrive `cm-map.json` nel ramo `prezzi`; prezzo di oggi e storico vengono poi dal listino giornaliero.
- Ricerca per nome: per giapponese, cinese e coreano si scrive il nome italiano del Pokémon (anche con ex, V, GX, Mega, Alola…), grazie a `nomi.json` generato da `scripts/nomi.mjs` con i dati di PokeAPI.
- Backup ed import in un file JSON dalla scheda "Backup".

## Installazione su iPhone
1. Apri il sito in Safari.
2. Condividi → "Aggiungi alla schermata Home".
