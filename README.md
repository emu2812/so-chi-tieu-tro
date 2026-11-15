# Sổ Chi Tiêu Trọ — bản Cloudflare

Web sổ chi tiêu trọ chạy trên Cloudflare Workers, có link công khai:
https://so-chi-tieu-tro.nguyenhailinh140101.workers.dev/

- `worker.mjs` — toàn bộ máy chủ: trang (nhúng base64) + API `POST /api/action`.
  Mỗi phòng là một Durable Object (`LedgerStore`), dữ liệu không hết hạn.
  Mật khẩu chỉ lưu dạng băm SHA-256 kèm muối riêng từng người.
- `assets/index.html` — trang giao diện (nguồn). Sau khi sửa trang phải chạy
  `node tools/embed-page.mjs` để nhúng lại vào `worker.mjs`.
- `tests/local-test.mjs` — bộ test luật nghiệp vụ: `node tests/local-test.mjs`.
- Triển khai: dùng helper dùng chung
  `python3 ~/workspace/custom-connectors/custom.cloudflare/bin/cf.py deploy-ledger2 worker.mjs`
  (lần đầu, đăng ký class Durable Object) / `deploy-ledger worker.mjs` (các lần sau),
  rồi `cf.py subdomain so-chi-tieu-tro`.
