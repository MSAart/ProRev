# Bot Pencatat Transaksi WhatsApp

Webhook Node.js untuk WhatsApp Cloud API Meta. Bot memverifikasi signature Meta, menyaring satu ID grup, mencatat transaksi dan item ke SQLite, serta menyediakan ekspor CSV.

## Konfigurasi Meta

1. Pastikan akun WhatsApp Business Anda memiliki akses Groups API dan buat grup lewat alur resmi Meta. Bot tidak bisa bergabung ke atau membaca riwayat grup WhatsApp biasa yang sudah ada.
2. Di Meta for Developers, siapkan aplikasi dengan produk WhatsApp, nomor bisnis, dan webhook HTTPS publik.
3. Isi callback URL sebagai `https://DOMAIN/webhook`, verification token sesuai `META_VERIFY_TOKEN`, lalu subscribe ke field `messages`.
4. Dapatkan `META_APP_SECRET` dari pengaturan aplikasi Meta. Isi juga ID grup yang diizinkan.

Cloud API tidak mengenakan biaya instalasi proyek ini. Penggunaan produksi tidak dijamin gratis; biaya pesan atau ketentuan lain dari Meta dapat berlaku. Periksa eligibility dan harga di dashboard Meta.

## Menjalankan di macOS

Perlu Node.js 20 atau lebih baru.

```sh
npm install
cp .env.example .env
```

Edit `.env` dan masukkan nilai asli:

```dotenv
PORT=8080
META_APP_SECRET=app_secret_dari_meta
META_VERIFY_TOKEN=token_verifikasi_buatan_sendiri
WHATSAPP_GROUP_ID=id_grup_dari_meta
ADMIN_TOKEN=token_rahasia_untuk_csv
DATABASE_PATH=transactions.sqlite3
```

Jangan commit `.env` atau membagikan App Secret. Jalankan server:

```sh
npm start
```

Meta memerlukan callback HTTPS yang dapat diakses dari internet. Server aplikasi berjalan pada port `8080` dan tidak menyediakan TLS sendiri; gunakan HTTPS reverse proxy, tunnel, atau hosting yang Anda percayai. Periksa `http://localhost:8080/health` untuk memastikan aplikasi hidup.

## Deploy ke Render

Repo ini menyediakan [render.yaml](render.yaml) untuk web service Node.js, health check, environment variables rahasia, dan persistent disk SQLite di `/var/data`. Hubungkan repo GitHub ke Render, pilih **New + > Blueprint**, lalu deploy Blueprint tersebut. Isi `META_APP_SECRET`, `META_VERIFY_TOKEN`, `WHATSAPP_GROUP_ID`, dan `ADMIN_TOKEN` saat diminta atau di menu Environment service. Jangan masukkan secret ke `render.yaml`.

Blueprint memakai plan `starter` karena persistent disk memerlukan plan berbayar. Cek harga Render sebelum deploy. Plan gratis tidak menyediakan persistent disk untuk data SQLite yang tahan restart; bila harus memakai free plan, gunakan database eksternal yang persisten dan ubah konfigurasi storage sebelum mencatat transaksi nyata. Render mengatur `PORT` secara otomatis.

Setelah deploy, salin URL HTTPS service, misalnya `https://nama-service.onrender.com`, ke webhook Meta sebagai `https://nama-service.onrender.com/webhook`. Pastikan verification token sama dengan `META_VERIFY_TOKEN`, subscribe ke `messages`, dan periksa `https://nama-service.onrender.com/health`.

## Format Transaksi

Kirim sebagai teks atau caption gambar:

```text
Transaksi beli#46
List item
1. Dragon Diamond | income brainrot 2b/s | 165k
2. Item lainnya | 450m/s | 25 ribu
```

Bot mencatat nomor transaksi, jenis beli, nomor dan nama setiap item, income per detik, dan harga satuan. Total dihitung dari jumlah harga item. Satuan harga `k`, `rb`, `ribu`, `jt`, dan `juta` didukung; rate menggunakan `m/s` atau `b/s`. Caption dapat diproses, tetapi tulisan yang hanya terlihat di gambar belum dibaca dengan OCR.

## Ekspor CSV

```sh
curl -H "Authorization: Bearer $ADMIN_TOKEN" \
  http://localhost:8080/transactions.csv -o transaksi.csv
```

Ekspor berisi ID pengirim dan teks asli; perlakukan sebagai data sensitif. Pastikan anggota grup mengetahui bahwa bot mencatat transaksi. Transaksi yang diproses sebaiknya tetap diperiksa sebelum menjadi pembukuan resmi.

## Tes

```sh
npm test
```