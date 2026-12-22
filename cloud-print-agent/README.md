# OnePrint Cloud Print Agent (MX Linux)

Agent ini adalah worker cloud-print untuk nota A5 OnePrint. Ia **terpisah** dari printer bridge thermal/Phomemo yang sudah ada.

## Perilaku

- Memantau `/printRequests/{uid}/{jobId}` di Firebase Realtime Database.
- Merender HTML nota yang dibuat oleh fungsi nota OnePrint saat ini menjadi PDF A5 menggunakan Chromium.
- Untuk `kind: print`, mengirim PDF ke printer USB yang terpasang di MX Linux melalui CUPS (`lp`).
- Untuk `kind: pdf`, mengunggah PDF ke Firebase Storage dan mengembalikan signed URL sementara.
- Tidak mengubah template nota; HTML/CSS dikirim dari `buildReceipt()` yang sudah ada.
- Tidak menggunakan atau mengubah `printer-bridge`, `scanner.html`, `t02-label.html`, atau alur Phomemo T02.

## Persiapan MX Linux

1. Pastikan printer USB sudah terpasang dan bisa mencetak dari CUPS.
2. Periksa nama antrean:

   ```bash
   lpstat -p -d
   ```

3. Jika perlu, tetapkan printer default:

   ```bash
   sudo lpoptions -d NAMA_ANTREAN
   ```

4. Pasang kebutuhan sistem dan Node.js 20 atau lebih baru:

   ```bash
   sudo apt update
   sudo apt install -y cups cups-client
   ```

5. Masuk ke folder ini, lalu:

   ```bash
   npm install
   npx playwright install --with-deps chromium
   ```

## Firebase Admin

- Buat service account khusus worker dengan akses Realtime Database dan Firebase Storage.
- Simpan JSON service-account di luar repository, misalnya:
  `/etc/oneprint/print-agent-service-account.json`.
- Jangan pernah mengunggah file service-account ke GitHub.
- Salin `.env.example` menjadi `.env`, lalu sesuaikan lokasi credential, database URL, dan bucket.

Jalankan uji awal:

```bash
npm start
```

Health check lokal: `http://127.0.0.1:18182/health`.

## Service systemd

Contoh unit tersedia di `oneprint-cloud-print.service`. Sesuaikan `User`, `WorkingDirectory`, dan `EnvironmentFile` sebelum mengaktifkannya.

## Integrasi Firebase Rules

File `firebase-rtdb-rules.snippet.json` adalah **potongan** aturan untuk digabungkan dengan rules proyek yang sudah ada. Jangan mengganti seluruh rules produksi dengan potongan ini.

Aturan membatasi user agar hanya dapat membuat request di UID miliknya sendiri dan hanya membaca status miliknya. Worker menggunakan Admin SDK sehingga dapat mengubah status.

## Catatan operasional

- Status `submitted` berarti CUPS menerima perintah, bukan bukti sensor printer telah menyelesaikan cetak fisik.
- Jika agent mati tepat ketika pekerjaan sedang diproses, periksa antrean CUPS sebelum mengirim ulang agar tidak terjadi cetak ganda.
- PDF membutuhkan agent online karena file dibuat di server lalu diunggah ke Storage.
- Gunakan hanya jaringan keluar HTTPS; tidak perlu membuka port masuk router.
