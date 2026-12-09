# Kasus T: pencarian kandidat tightening

**Keputusan (pemilik proyek, 9 Des 2026): mode `SYNTHETIC`**, dengan pasangan `src/sample/specs/synthetic/*` dan elemen `MedicationRequest.dosageInstruction`. Tidak ada kandidat yang lolos filter. Rinciannya ada di bagian "Keputusan Step 6", dan bagian-bagian sebelumnya adalah bukti yang mendasarinya.

## Step 5: `find-tightening.ts` pada package asli

- Perintah: `npx tsx scripts/find-tightening.ts spec-src/3.1.1/package spec-src/6.1.0/package`
- Selesai: **9 Des 2026 pukul 21:02:50 WIB (UTC+7)**. Timebox 2 jam untuk Step 6 (V12-18) dihitung dari sini dan berakhir pukul 23:02:50 WIB.
- Exit code: 0.
- Output utuh: **kosong**. stdout 0 baris (tidak ada kandidat) dan stderr 0 baris (tidak ada file yang dilewati).

Skrip hanya membaca file `StructureDefinition-*.json` di tingkat atas kedua folder. Folder `example/` tidak dibaca.

**Setelah perbaikan (9 Des 2026 pukul 22:21:39 WIB):** skrip dijalankan ulang pada kedua package yang sama, dan hasil Step 5 tetap sama: exit code 0, stdout dan stderr kosong. Perbaikannya: elemen tanpa tipe bukan kandidat, tipe kedua versi dibandingkan setelah diurutkan, dan `base.max` dibaca per elemen.

## Pengecekan mandiri dari JSON mentah

Output kosong itu diperiksa dengan skrip terpisah yang membaca file JSON yang sama secara langsung, tanpa `normalizeSnapshot`, `diffSnapshots`, maupun filter di `find-tightening.ts`.

- Package 3.1.1 memuat 30 file `StructureDefinition-*.json` dan package 6.1.0 memuat 59. Ada 29 pasangan berdasarkan `url`.
- `us-core-condition` hanya ada di 3.1.1. Package 6.1.0 memuat `us-core-condition-encounter-diagnosis` dan `us-core-condition-problems-health-concerns` dengan canonical lain, jadi keduanya tidak dipasangkan. Ada 30 definisi yang hanya ada di 6.1.0.
- Perubahan kardinalitas pada elemen root-level (satu titik, tanpa `:`) di ke-29 pasangan: 4 mengetat, 11 melonggar, 0 campuran.
- Elemen yang `min`-nya naik dari 0 menjadi 1 atau lebih, pada kedalaman apa pun, ada lima. Semuanya gugur oleh filter plan:

| Profil | Elemen | Tipe | 3.1.1 → 6.1.0 | `base.max` | Gugur karena |
| - | - | - | - | - | - |
| `us-core-ethnicity` | `Extension.extension` | Extension | 0..* → 1..* | * | slicing di kedua versi |
| `us-core-pulse-oximetry` | `Observation.code.coding` | Coding | 0..* → 2..* | * | bukan root-level; slicing di kedua versi |
| `us-core-race` | `Extension.extension` | Extension | 0..* → 1..* | * | slicing di kedua versi |
| `us-core-smokingstatus` | `Observation.category` | CodeableConcept | 0..* → 1..* | * | slicing di 6.1.0 |
| `us-core-smokingstatus` | `Observation.effective[x]` | dateTime, Period, Timing, instant → dateTime | 0..1 → 1..1 | 1 | elemen pilihan `[x]`; slicing di 6.1.0; tipe berbeda |

- Elemen wajib yang baru ada di 6.1.0 pada kedalaman satu titik ada tiga, dan ketiganya slice: `Observation.category:us-core` (`us-core-observation-lab`), `Observation.category:SocialHistory` dan `Observation.effective[x]:effectiveDateTime` (`us-core-smokingstatus`).

## Cek silang dengan halaman perbandingan HL7 (spec S33)

Sumber: <https://www.hl7.org/fhir/us/core/STU6.1/comparison-v3.1.1/index.html> dan 30 halaman perbandingan profil (`sd-*.html`) yang ditautkannya, yaitu ke-29 profil yang berpasangan ditambah `SimpleQuantity`. Diunduh 9 Des 2026 sekitar pukul 21.08 WIB.

- Ke-30 halaman memuat 18 pesan kardinalitas: 5 tentang minimum yang naik, 12 tentang minimum yang turun, dan 1 tentang maksimum. Setiap pesan muncul dua kali di halamannya (tabel pesan dan tampilan struktur), dan jumlah kemunculannya memang 36, tanpa selisih di halaman mana pun.
- Lima pesan tentang minimum yang naik sama dengan lima baris di atas:

| Halaman perbandingan | Path | Pesan HL7 |
| - | - | - |
| `us-core-ethnicity` | `Extension.extension` | Element minimum cardinalities differ: '0' vs '1' |
| `us-core-pulse-oximetry` | `Observation.code.coding` | Element minimum cardinalities differ: '0' vs '2' |
| `us-core-race` | `Extension.extension` | Element minimum cardinalities differ: '0' vs '1' |
| `us-core-smokingstatus` | `Observation.category` | Element minimum cardinalities differ: '0' vs '1' |
| `us-core-smokingstatus` | `Observation.effective[x]` | Element minimum cardinalities differ: '0' vs '1' |

- Dari 12 pesan tentang minimum yang turun, 11 adalah ke-11 pelonggaran root-level yang ditemukan pengecekan mandiri, termasuk `MedicationRequest.requester` dan `MedicationRequest.authoredOn`. Satu lagi adalah `DocumentReference.content.attachment.contentType`, yang bukan root-level.
- Pesan tentang maksimum adalah `Practitioner.address.line` ('2147483647' vs '4'), yang juga bukan root-level.
- Kesimpulan: perbandingan resmi HL7 tidak mencatat kenaikan `min` yang tidak ditemukan skrip.

## Step 6: tidak ada kandidat

**Tidak ada kandidat yang lolos filter plan.** Dua perubahan resmi yang paling dekat ada di profil US Core Smoking Status Observation. Keduanya gugur oleh syarat yang tidak bisa dilonggarkan tanpa mengubah engine:

1. `Observation.effective[x]`, 0..1 → 1..1. Versi 6.1.0 mewajibkan setiap catatan status merokok menyebut kapan status itu diamati. Elemen ini elemen pilihan `[x]` (di JSON namanya `effectiveDateTime`), di 6.1.0 di-slice menurut tipe, dan tipenya menyempit dari empat menjadi satu. Filter plan menolak ketiganya.
2. `Observation.category`, 0..* → 1..*. Versi 6.1.0 mewajibkan setiap catatan status merokok diberi kategori `social-history`. Kewajiban itu datang dari slice baru yang dikunci ke satu kode terminology, jadi kriteria (b) tidak terpenuhi. Tipenya `CodeableConcept`, dan kandidat dengan tipe kompleks selain `Reference` dan `Dosage` memakai Kasus T sintetis.

## Keputusan Step 6

Diputuskan pemilik proyek pada 9 Des 2026. Keputusan diterima sebelum pukul 21.24 WIB, di dalam timebox yang berakhir 23:02:50 WIB. Untuk G02: fallback sintetis diputuskan 9 Des.

- **Mode: `SYNTHETIC`**, dengan pasangan `src/sample/specs/synthetic/*` (versi 1.0.0 → 2.0.0) dan elemen `MedicationRequest.dosageInstruction`, 0..* → 1..*. Elemen itu sudah ada di registry, jadi registry tidak berubah.
- **Alasan:** tidak ada kandidat yang lolos filter. Kelima kenaikan minimum di US Core 3.1.1 → 6.1.0 bergantung pada slicing, elemen `[x]`, atau terminology, dan cek silang HL7 cocok.
- **Label "Synthetic" wajib tampil** di assessment, finding, deskripsi work item, dan video.
- **Isi `CASE_T` yang tidak ada di plan**, ditetapkan pemilik proyek:
  - `oneLiner`: "Synthetic specification 2.0.0 makes dosage instructions required: every medication request must now include at least one."
  - `source.sourceUrl` dan `target.sourceUrl`: `"synthetic"`, sama dengan konvensi test.
- **Fixture:** `src/sample/fixtures/case-t.missing.json` tidak memuat `dosageInstruction`. `src/sample/fixtures/case-t.fixed.json` sama persis, ditambah `dosageInstruction: [{ "text": "Synthetic: once daily" }]`.
- **Matriks penerimaan** (`tests/sample/case-t.test.ts`, hasil `relate` atas `runTargetedCheck`):

| Artifact | vs source (1.0.0) | vs target (2.0.0) |
| - | - | - |
| `artifactMissing` | `ENTAILS` | `DISJOINT` |
| `artifactFixed` | `ENTAILS` | `ENTAILS` |

Baris pertama adalah bukti bahwa kegagalannya disebabkan upgrade, bukan kegagalan yang sudah ada sebelumnya.

## Dampak ke naskah video dan Devpost


- Kasus T sintetis. Naskah tidak boleh menyebut "Version 6.1.0 tightens …" dan tidak boleh mengklaim menangkap tightening nyata.
- Bagian US Core yang nyata adalah pelonggaran `requester` dan `us-core-21`.
- Tightening ditunjukkan dengan spesifikasi sintetis berlabel.
- Tempat yang terkena di spec: storyboard 21.1 (baris 0:50–1:40, klaim "Menangkap tightening nyata") dan Lampiran E, Scene 3 ("Catching a real tightening", VO "Version 6.1.0 tightens [Case T, one sentence]"). Langkah pertama mengisi `[Case T]` dengan `CASE_T.oneLiner`, jadi kalimat pembuka VO itu ikut diganti, bukan hanya diisi.
