# Bot Pencatat Transaksi WhatsApp

Webhook Python sederhana untuk menerima pesan teks dari satu grup WhatsApp yang dibuat melalui WhatsApp Groups API, mencatat transaksi yang formatnya dikenali ke SQLite, dan mengekspornya sebagai CSV.

## Prasyarat Meta

- Pastikan akun WhatsApp Business Anda benar-benar memiliki akses ke Groups API. Akses fitur grup memiliki persyaratan dan ketersediaan tersendiri; aplikasi ini tidak dapat mengaktifkannya atau melewati eligibility Meta.
- Buat grup khusus bot melalui alur Groups API yang tersedia untuk akun Anda. Bot ini tidak dapat bergabung ke atau membaca riwayat grup WhatsApp biasa yang sudah ada.
- Siapkan aplikasi Meta, WhatsApp Business Account, webhook HTTPS publik, App Secret, verification token, dan ID grup dari alur API Meta.
- Langganan webhook ke field `messages` pada konfigurasi WhatsApp.

Cloud API tidak mengenakan biaya instalasi aplikasi ini. Penggunaan produksi tidak dijamin gratis; biaya pesan atau ketentuan lain dari Meta dapat berlaku. Periksa tarif dan eligibility di dashboard/dokumentasi Meta sebelum produksi.

## Menjalankan

Gunakan Python 3.9 atau lebih baru. Tidak ada paket pihak ketiga yang perlu dipasang.

```sh
export META_APP_SECRET='app-secret-dari-meta'
export META_VERIFY_TOKEN='token-verifikasi-buatan-anda'
export WHATSAPP_GROUP_ID='id-grup-dari-meta'
export ADMIN_TOKEN='token-rahasia-untuk-unduh-csv'
export PORT=8080
python3 bot.py
```

Atur callback URL Meta ke `https://alamat-publik-anda/webhook` dan isi verification token yang sama dengan `META_VERIFY_TOKEN`. Server ini tidak menyediakan TLS sendiri; gunakan HTTPS reverse proxy atau tunnel yang Anda percayai. Pastikan webhook Meta dapat menjangkau server sebelum mengandalkan pencatatan produksi.

Database dibuat otomatis di `transactions.sqlite3`. Ganti lokasinya dengan mengatur `DATABASE_PATH`.

## Format Pesan

Untuk daftar item Brainrot, kirim teks atau caption gambar dengan pola berikut:

```text
Transaksi beli#46
List item
1. Dragon Diamond | income brainrot 2b/s | 165k
2. Item lainnya | 450m/s | 25 ribu
```

Bot mencatat nomor transaksi, jenis beli, nomor dan nama tiap item, income per detik, dan harga satuan. Total transaksi dihitung dari penjumlahan harga item. Satuan harga seperti `k`, `rb`, `ribu`, `jt`, dan `juta` didukung; rate item menggunakan `m/s` atau `b/s`.

Transaksi umum juga bisa dikirim seperti `Pemasukan 1,5 jt penjualan` atau `Pengeluaran Rp 20.000 parkir`. Pesan ambigu atau tidak mengikuti format akan diabaikan. Bot membaca teks dan caption, bukan isi visual foto struk; nominal di dalam gambar tidak diekstrak dengan OCR. Pesan yang berhasil dicatat tetap perlu diperiksa manusia sebelum dipakai sebagai pembukuan resmi.

## Ekspor

Unduh CSV dengan token admin:

```sh
curl -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://alamat-publik-anda/transactions.csv -o transaksi.csv
```

Endpoint `/health` hanya untuk pemeriksaan status. Ekspor berisi ID pengirim dan teks pesan asli; jaga database dan token admin sebagai data sensitif. Pastikan anggota grup mengetahui bahwa bot mencatat transaksi.

## Tes

```sh
python3 -m unittest -v
```