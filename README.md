# Le mie carte

Web app offline per catalogare le carte Pokémon TCG (italiano, giapponese, cinese tradizionale e semplificato, coreano).

- La collezione resta solo sul telefono (IndexedDB) e non viene inviata da nessuna parte.
- Catalogo e immagini da [TCGdex](https://tcgdex.dev/); se manca un'immagine si usa quella inglese (per l'italiano) o giapponese (per coreano e cinese tradizionale). Per il giapponese, se il catalogo non indica l'immagine, l'app prova comunque l'indirizzo standard di TCGdex.
- Wishlist: dalla scheda di una carta tocca "☆ Aggiungi alla wishlist"; quando segni la prima copia la carta esce da sola dalla wishlist.
- Varianti (normale, reverse, Poké Ball, Master Ball, holo, 1ª edizione…) con le copie di ciascuna, lette dalla scheda della carta su TCGdex.
- Prezzi: tendenza di Cardmarket (in euro) per ogni variante, costo per completare un'espansione e per la wishlist, valore della collezione. Per l'italiano il prezzo è quello di tutte le lingue; per cinese e coreano è una stima dalla versione giapponese.
- Storico: ogni giorno GitHub Actions (`.github/workflows/prezzi.yml`, script `scripts/prezzi.mjs`) scarica il listino pubblico di Cardmarket e salva il prezzo di tutte le carte Pokémon singole nel ramo `prezzi`. L'app lo legge per i grafici di ogni carta e della collezione; nei giorni non coperti usa quello che ha salvato sul telefono.
- Backup ed import in un file JSON dalla scheda "Backup".

## Installazione su iPhone
1. Apri il sito in Safari.
2. Condividi → "Aggiungi alla schermata Home".
