# peppitness

**Allenamento, alimentazione e progressi in un posto solo.**

PWA mobile-first per seguire una scheda di allenamento e un piano alimentare giorno per giorno: la seduta di oggi, le serie da completare, il recupero e i pasti della giornata.

<p align="center">
  <img src=".github/readme/landing.png" width="200" alt="Pagina di benvenuto">
  <img src=".github/readme/scheda.png" width="200" alt="La scheda del giorno">
  <img src=".github/readme/seduta.png" width="200" alt="Seduta in corso con timer di recupero">
  <img src=".github/readme/riepilogo.png" width="200" alt="Riepilogo con record personale">
</p>

## Funzionalità

- **Allenamento**: programmi a cicli settimanali, serie e carichi registrati durante la seduta, timer di recupero con avviso, record personali e riepilogo a fine allenamento.
- **Alimentazione**: piano con periodo di validità, calorie stimate dagli alimenti e diario dei pasti.
- **Progressi**: costanza settimanale e andamento di ogni esercizio.
- **Fine programma.** Alla scadenza puoi estendere il ciclo o chiuderlo per salvare il Wrapped in **Storico → Passati**. Puoi creare il ciclo successivo da zero o ripartire dalla struttura del precedente.
- **Importazione**: scheda e dieta da due modelli Word strutturati, letti sul dispositivo e confermati con un'anteprima modificabile.
- **Offline**: le registrazioni restano sul telefono e si sincronizzano quando torna la rete.

### Calorie attive del blocco pesi

Il riepilogo e il dettaglio storico stimano il consumo oltre il riposo durante i pesi, recuperi ordinari inclusi. Usano i secondi del blocco restituiti da `sessionTiming` e l’ultima pesata entro la data della seduta. Correggere quella pesata aggiorna anche lo storico. Il calcolo avviene sul dispositivo.

Per una seduta precedente al cronometro, l’app può stimare la durata dagli orari salvati di avvio e chiusura, sottraendo il cardio registrato. Usa l’intervallo se l’avvio cade nella data della seduta e se intercorre almeno un minuto e meno di quattro ore. I ritardi di sincronizzazione possono alterare questa durata, indicata come approssimativa.

Il riferimento per una seduta con più esercizi e serie da 8–15 ripetizioni è la voce 02054, pari a 3,5 MET lordi. L’app usa `(3,5 − 1) × 3,5 × kg / 200 × minuti` e arrotonda alle decine solo per la lettura. Con età ignota assume il riferimento adulto. Con età nota lo applica tra i 19 e i 59 anni. [Compendium 2024, attività di condizionamento](https://pacompendium.com/conditioning-exercise/) · [Fascia d’età](https://pacompendium.com/adult-compendium/)

Usare 3,5 MET come media dell’intero blocco è un’approssimazione di Peppitness. La revisione del 2024 distingue lavoro, pause e recupero successivo e riporta l’indicazione di applicare i MET ai periodi attivi. Il diario misura soltanto la durata del blocco. Pause lunghe possono quindi gonfiare la stima. [Revisione, §4.5](https://pmc.ncbi.nlm.nih.gov/articles/PMC11393209/)

La tabella 2 di Lytle stima direttamente le kcal nette con `0,874 × altezza(cm) − 0,596 × età(anni) − 1,016 × massa grassa(kg) + 1,638 × massa magra DXA(kg) + 2,461 × volume(kg)/1000 − 110,742`. Il volume somma ripetizioni per kg sollevati in ogni serie. Il protocollo comprendeva sette esercizi su macchine pneumatiche Keiser, riscaldamento al 60% del massimale stimato e due o tre serie al 70%, con partenze ogni due minuti. Il diario non verifica la percentuale del massimale né la cadenza effettiva. Un plank a secondi e un carico per manubrio o per lato rendono inoltre incompleto o ambiguo il tonnellaggio. Peso meno massa grassa darebbe una massa priva di grasso che comprende anche il minerale osseo, mentre lo studio ha usato la massa magra DXA. Per queste ragioni anche una pesata completa mantiene il metodo MET. Il SEE di 28,5 kcal riguarda il modello sul campione studiato. [Lytle et al., tabelle 1–2 e protocollo](https://www.researchgate.net/publication/331134846_Predicting_Energy_Expenditure_of_an_Acute_Resistance_Exercise_Bout_in_Men_and_Women)

## Stack

- **Frontend**: React 19 + TypeScript, build con [Vite](https://vite.dev) e installabile come PWA (`vite-plugin-pwa`).
- **Backend**: [Supabase](https://supabase.com): Postgres con Row Level Security su ogni tabella, Auth e RPC atomiche per i salvataggi.

## Sicurezza

- **Autenticazione a due fattori** (TOTP con app di autenticazione). Quando è attiva, non la controlla solo l'interfaccia: le policy del database richiedono una sessione `aal2`.
- Ogni account vede solo i propri dati, garantito dalle policy RLS.
- Accesso su invito: niente registrazioni pubbliche.

## Backup automatici

Il piano Free di Supabase non include backup, quindi li fa una [GitHub Action](.github/workflows/backup.yml) ogni notte:

1. dump di schema e dati, in sola lettura;
2. prova di ripristino in un Postgres effimero in Docker, con confronto di hash e conteggi delle righe;
3. archivio cifrato con [age](https://age-encryption.org) (la chiave privata non lascia il mio PC) e conservato 30 giorni come artifact.

## Sviluppo

Per provare la corsa, apri **Scheda → Gestisci la scheda → Corsa** e seleziona il [JSON dimostrativo](examples/running-program.json). Conferma l’anteprima e seleziona una delle date del file nel calendario. Nello stesso pannello, **Zone cardiache** consente di impostare i cinque intervalli BPM personali. Puoi cambiare le date nel JSON prima di importarlo. Le durate del file sono in secondi, le distanze in chilometri e l’attivazione sostituisce il programma di corsa precedente.

Per trascrivere una corsa di oggi o del passato, usa **Registra corsa svolta** nella seduta. Nei giorni senza una seduta in programma trovi **Registra corsa libera** nella Scheda. Nei giorni con una seduta prevista la stessa azione è disponibile in **Gestisci la scheda → Corsa**. Basta inserire distanza e durata totale. In **Scheda → Storico → Corsa** puoi rileggere, correggere ed eliminare i risultati. Il confronto usa la prescrizione e le zone del giorno registrate al momento del salvataggio. I programmi già salvati prima della fase 2 ricevono il loro identificatore stabile alla prima sincronizzazione.

```bash
npm ci
cp .env.example .env   # URL e chiave pubblica del progetto Supabase
npm run dev        # server di sviluppo
npm test           # test unitari
npm run build:pwa  # build di produzione della PWA
```

### Come nasce la panoramica del Wrapped

Il riepilogo usa la durata salvata nel programma e le sue sedute concluse. Per ogni gruppo confronta carichi a parità di ripetizioni o ripetizioni allo stesso carico. Dà precedenza a una progressione in cui almeno due settimane superano il valore iniziale, poi alla stabilità, alle variazioni e ai picchi isolati. A parità di esito valuta la presenza di serie a inizio e fine, il numero di fasi coperte, le settimane di conferma, le settimane e le sedute confrontabili e l’intervallo tra i due estremi. In caso di ulteriore parità ordina per nome e identificativo dell’esercizio.

Mostra fino a tre serie registrate. La serie centrale deve cadere vicino a metà ciclo. Cerca il miglior risultato confrontabile nelle ultime tre settimane e, se lì mancano serie utili, usa l’ultima serie confrontabile. Se ha solo un risultato utile per un gruppo, mostra quella serie con la sua settimana. Le sedute di prova e le serie registrate su un macchinario diverso restano nello Storico e nei totali.

La storia «La tua progressione» usa la stessa regola tra i vincitori dei gruppi e compare quando almeno un esercizio ha una progressione confermata.

Per riprodurre il collaudo con account sintetici, avvia Supabase in locale con le migrazioni applicate ed esegui `npm run test:workout-history:local`. Il test apre Chrome e verifica la chiusura, l’estensione, il Wrapped salvato, la copia del programma e l’allenamento libero prima del ciclo successivo.
