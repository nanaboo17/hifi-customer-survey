-- Add moving-location survey outcome without changing existing responses.
-- Apply in the HiFi Supabase SQL Editor before deploying the new survey option.
BEGIN;
ALTER TABLE public.survey_responses DROP CONSTRAINT IF EXISTS survey_responses_selected_reason_check;
ALTER TABLE public.survey_responses ADD CONSTRAINT survey_responses_selected_reason_check CHECK (
 selected_reason IN (
 'Kendala Jaringan Internet',
 'Sedang Tidak di Rumah',
 'Menggunakan Provider Internet Lain',
 'Harga Paket Kurang Sesuai dengan Anggaran',
 'Sudah Tidak Membutuhkan Layanan Internet',
 'Alasan Lainnya',
 'Koneksi Internet Bermasalah',
 'Sedang Jarang Berada di Rumah',
 'Sementara Tidak Menggunakan Layanan',
 'Tidak Ada Isu',
 'Sedang Cuti / Liburan',
 'Kendala Internet',
 'Penggunaan Internet Berkurang',
 'Sedang / Berencana Liburan di Bulan Desember',
 'Sedang Liburan',
 'Tidak Ada Kendala',
 'Pindah Lokasi'
 )
);
ALTER TABLE public.survey_responses DROP CONSTRAINT IF EXISTS survey_moving_location_check;
ALTER TABLE public.survey_responses ADD CONSTRAINT survey_moving_location_check CHECK (
 selected_reason <> 'Pindah Lokasi'
 OR length(trim(coalesce(additional_reason,''))) BETWEEN 3 AND 500
);
COMMIT;
