# Le mie carte

Web app offline per catalogare le carte Pokémon TCG (italiano, giapponese, cinese tradizionale e semplificato, coreano).

- La collezione resta solo sul telefono (IndexedDB) e non viene inviata da nessuna parte.
- Catalogo e immagini da [TCGdex](https://tcgdex.dev/); se manca un'immagine si usa quella inglese (per l'italiano) o giapponese (per coreano e cinese tradizionale). Per il giapponese, se il catalogo non indica l'immagine, l'app prova comunque l'indirizzo standard di TCGdex.
- Wishlist: dalla scheda di una carta tocca "☆ Aggiungi alla wishlist"; quando segni la prima copia la carta esce da sola dalla wishlist.
- Varianti (normale, reverse, Poké Ball, Master Ball, holo, 1ª edizione…) con le copie di ciascuna, lette dalla scheda della carta su TCGdex.
- Prezzi: tendenza di Cardmarket (in euro) per ogni variante, costo per completare un'espansione e per la wishlist, valore della collezione. Per l'italiano il prezzo è quello di tutte le lingue; per cinese e coreano è una stima dalla versione giapponese.
- Storico: ogni giorno GitHub Actions (`.github/workflows/prezzi.yml`, script `scripts/prezzi.mjs`) scarica il listino pubblico di Cardmarket e salva il prezzo di tutte le carte Pokémon singole nel ramo `prezzi`. L'app lo legge per i grafici di ogni carta e della collezione; nei giorni non coperti usa quello che ha salvato sul telefono.
- Rarità in tutte le lingue (Catalogo → "Per rarità", oppure dentro un'espansione): ogni carta conta una volta sola in qualsiasi lingua. La stessa carta in italiano e giapponese è riconosciuta da Pokémon, illustratore e PS (o tipo e illustratore per Allenatori ed Energie). Il valore delle mancanti usa il prezzo più basso tra le lingue, con la bandiera.
- Wishlist con le lingue accettate: per ognuna l'app trova la stessa carta e ne mostra il prezzo; prenderla in una qualsiasi di quelle lingue la toglie dalla wishlist.
- Backup ed import in un file JSON dalla scheda "Backup".

## Installazione su iPhone
1. Apri il sito in Safari.
2. Condividi → "Aggiungi alla schermata Home".
