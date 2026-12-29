# 🎬 VietStream — Addon phim Việt cho Nuvio / Stremio

Addon tổng hợp luồng xem phim từ các nguồn Việt Nam, hỗ trợ đầy đủ **Vietsub (phụ đề), Lồng tiếng, Thuyết minh**.
Việt theo giao thức addon chuẩn của Stremio nên cài trực tiếp vào **Nuvio** (Android/iOS) và **Stremio v4/Web**.

Đã test thật với phim điện ảnh & phim bộ (IMDb ID → stream m3u8 phát trực tiếp).

> 📺 **Muốn dùng không cần server?** Repo còn kèm **plugin Nuvio** (JS chạy trong app, hệ plugin NuvioMobile) tại
> [`nuvio-plugin/`](nuvio-plugin/README.md) — cài bằng URL:
> `https://raw.githubusercontent.com/henryhnguy/vietstream-nuvio-addon/main/nuvio-plugin/manifest.json`

## 📡 Các nguồn được hỗ trợ

| Nguồn | API | Trạng thái | Ghi chú |
|---|---|---|---|
| **KKphim** | `phimapi.com` | ✅ Hoạt động tốt | m3u8 trực tiếp, có sẵn IMDb ID, catalog + thể loại đầy đủ |
| **Xem20 (Xem14 cũ)** | `xem20.net` app API | 🔐 Cần tài khoản | Dùng **app JSON API chính thức** (reverse-engine từ XEM14-TV); cần `XEM20_LOGIN` + `XEM20_PASSWORD`; có catalog phim lẻ/phim bộ; trả video `downfshare` trực tiếp (~15 phút/ticket) |
| **NguonC** | `phim.nguonc.com/api` | ✅ Hoạt động tốt | Có m3u8 trực tiếp hoặc link StreamC (addon tự giải mã) |
| **Phim4K** | `vsmov.com/api` | ✅ Hoạt động | Nhóm VSMOV 4K, tự giải mã embed → `master.m3u8` trực tiếp kèm client-side headers; đặt thêm `PHIM4K_WORKER_URL` (Cloudflare Worker miễn phí trong `cloudflare-worker/`) để bóc header PNG giả cho ExoPlayer/AVPlayer |
| **VnStream** | cobephim.biz (API riêng) | ⚠️ Tuỳ mạng | Lấy m3u8 từ trang xem phim; một số nhà mạng chặn, khi đó nguồn này tự bỏ qua |
| **OPhim** | `ophim.live` (cấu hình được) | ⚠️ Tuỳ domain | OPhim gốc đã ngừng hoạt động; đổi domain bằng `OPHIM_API_URL` khi cần |

> ⚠️ **Xem20 domain:** chỉ dùng `xem20.net`. Các domain `xem20.com`, `xem20.org`, `xem20.best`
> là site cờ bạc không liên quan. Addon không tự đăng ký tài khoản, không commit/log credential, cookie hoặc ticket phát.

Nguồn nào chết/không truy cập được **tự động bỏ qua**, không làm treo addon hay các nguồn khác.

## ✨ Tính năng

- **Streams theo IMDb ID** — Nuvio mở bất kỳ phim nào (tt…), addon tra tên phim qua Cinemeta rồi tìm trên các nguồn Việt.
- **Chấm điểm khớp thông minh** — ưu tiên IMDb ID trùng > tên gốc khớp tuyệt đối > khớp một phần, kèm kiểm tra năm sản xuất và số mùa ("Phần N") để tránh nhầm phim bộ nhiều mùa.
- **Ghi nhãn audio** — mỗi stream ghi rõ `Vietsub / Lồng Tiếng / Thuyết Minh / Song Ngữ` + chất lượng (HD/FHD/4K) để phân biệt ngay trong danh sách stream.
- **Catalog cho Discover** — Phim lẻ, Phim bộ, Chiếu rạp, Hoạt hình, 4K…
- **Xem20 (app JSON API)** — đăng nhập bằng tài khoản (Bearer token giữ ở server), trả direct `downfshare` play URL; không proxy video qua Render để bảo vệ quota. Kèm catalog Phim lẻ / Phim bộ.
- **Tìm kiếm** — gõ tên phim (tiếng Việt không dấu hoặc tiếng Anh) là tìm được trên tất cả nguồn.
- **Meta + danh sách tập** — mở phim từ catalog có đầy đủ poster, mô tả, danh sách tập để xem tiếp.
- **Header phía client (không dùng proxy server)** — trả URL trực tiếp kèm `behaviorHints.notWebReady: true` và `behaviorHints.proxyHeaders.request` (`User-Agent`, `Referer`, `Origin`) để Nuvio/Stremio tự gắn header khi phát. Riêng Phim4K (VSMOV) ngụy trang segment TS bằng header PNG giả nên khi phát trực tiếp có thể cần player dựa trên MPV/VLC/FFmpeg.
- **Cache nhiều lớp** — catalog/search/meta/detail đều có TTL, giảm số request về nguồn.

## 🚀 Chạy local

Cần Node.js ≥ 18.

```bash
npm install
npm test
npm start
# → Manifest: http://localhost:7001/manifest.json
```

Trang chủ addon (xem trạng thái nguồn): http://localhost:7001/

## 📲 Cài vào Nuvio

1. Mở **Nuvio → Settings → Addons → Add Addon** (hoặc nút ➕ ở mục Addons).
2. Dán URL manifest:
   - Máy tính và điện thoại **cùng mạng Wi-Fi**: `http://<IP-máy-tính>:7001/manifest.json`
     (Xem IP bằng `ipconfig` trên Windows / `ifconfig` trên macOS-Linux. Ví dụ: `http://192.168.1.10:7001/manifest.json`)
   - Đã deploy lên cloud: dùng URL public, VD `https://ten-app.onrender.com/manifest.json`
3. Xác nhận — addon hiện trong Discover với các catalog phim Việt.

Stremio v4/Web cài y hệt: dán manifest URL vào ô *Add addon*.

## ☁️ Deploy (một cú bấm)

**Render — khuyên dùng, gói free** (region Singapore gần Việt Nam nhất):

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/henryhnguy/vietstream-nuvio-addon)

Bấm nút → đăng nhập Render bằng GitHub → chọn tên service → **Apply**. Xong lấy URL dạng `https://vietstream-addon.onrender.com`, manifest là `https://vietstream-addon.onrender.com/manifest.json`.

> Gói free của Render sẽ ngủ sau ~15 phút không ai truy cập; lần mở đầu tiên mất 30–60 giây để thức dậy (Nuvio chỉ cần đợi thêm chút khi mở lần đầu).

**Railway** (có giới hạn free hàng tháng):

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.app/new/template?template=https://github.com/henryhnguy/vietstream-nuvio-addon)

**Fly.io / VPS (Docker):** repo có sẵn `fly.toml` — cài [flyctl](https://fly.io/docs/flyctl/), chạy `flyctl launch` rồi `flyctl deploy`. Hoặc VPS bất kỳ:

```bash
docker build -t vietstream-addon .
docker run -d -p 7001:7001 --name vietstream vietstream-addon
```

## ⚙️ Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `PORT` | `7001` | Cổng HTTP |
| `PROVIDERS` | (tất cả) | Chỉ bật các nguồn liệt kê, VD `kkphim,nguonc,phim4k` (Xem20 vẫn cần credential) |
| `KKPHIM_API_URL` | `https://phimapi.com` | API KKphim |
| `NGUONC_API_URL` | `https://phim.nguonc.com/api` | API NguonC (tự fallback `nguonc.com/api`) |
| `PHIM4K_API_URL` | `https://vsmov.com/api` | API Phim4K/VSMOV |
| `PHIM4K_WORKER_URL` | — | URL Cloudflare Worker (`cloudflare-worker/phim4k-proxy.mjs`) để bóc header PNG giả của Phim4K ở edge thay vì qua Render |
| `XEM20_SITE_URL` | `https://xem20.net` | Domain phim Xem20/Xem14; không dùng các domain look-alike |
| `XEM20_LOGIN` / `XEM20_PASSWORD` | — | Tài khoản Xem20 (email + mật khẩu) cho luồng tự đăng nhập Bearer. Cần **cả hai** *hoặc* `XEM20_BEARER_TOKEN`; thiếu cả hai thì nguồn tự ẩn |
| `XEM20_BEARER_TOKEN` | — | Tuỳ chọn: token Bearer tĩnh. Nếu set, addon dùng thẳng token này thay vì gọi `/login` (tránh rate limit 10 lần/giờ). Token hết hạn thì phải thay bằng token mới |
| `XEM20_RELAY_URL` / `XEM20_RELAY_TOKEN` | `<PHIM4K_WORKER_URL>/xem20` / — | Relay tuỳ chọn khi Render bị `xem20.net` trả `HTTP 520`; mặc định dùng chung Worker `PHIM4K_WORKER_URL` (đặt `none` để tắt) |
| `OPHIM_API_URL` | `https://www.ophim.live` | API OPhim (đổi khi có domain clone mới) |
| `VNSTREAM_API_URL` | (API cobephim) | API VnStream |
| `VNSTREAM_SITE_URL` | `https://cobephim.biz` | Trang web VnStream |
| `CINEMETA_URL` | `https://v3-cinemeta.strem.io` | Cinemeta (tra IMDb → tên phim) |
| `TIMEOUT` / `TIMEOUT_STREAM` | `8000` / `9000` | Timeout request (ms) |
| `DEBUG` | — | Đặt `1` để log chi tiết catalog |

### Bật Xem20 trên Render

1. Mở service Render → **Environment** → **Add Environment Variable**.
2. Thêm `XEM20_LOGIN` (email) và `XEM20_PASSWORD` dưới dạng secret. Addon đăng nhập bằng **app JSON API chính thức** của xem20.net (Bearer token) — không cần cookie trình duyệt nữa. Không commit giá trị thật vào repo.
3. Nếu đã đặt `PROVIDERS`, thêm `xem20` vào danh sách.
4. Redeploy/Restart service, rồi refresh addon trong Nuvio/Stremio.

Xem20 phát trực tiếp từ `dl.downfshare.top`; addon không relay video qua Render free. Mỗi ticket phát chỉ hiệu lực ~15 phút nên addon luôn lấy ticket mới khi phát (không cache lâu).

Nếu Render báo `[xem20] Search HTTP 520` (do `xem20.net` chặn/drop IP datacenter của Render):
- Nếu đã đặt `PHIM4K_WORKER_URL`, addon **tự động** dùng chung Worker đó qua route `<PHIM4K_WORKER_URL>/xem20` (chỉ cần cập nhật code Worker từ [`cloudflare-worker/phim4k-proxy.mjs`](cloudflare-worker/phim4k-proxy.mjs) và tuỳ chọn thêm secret `RELAY_TOKEN` trùng với `XEM20_RELAY_TOKEN` trên Render).
- Nếu `xem20.net` vẫn chặn egress của Cloudflare Worker, chạy relay trên máy tính tại nhà (IP Việt Nam) mở qua `cloudflared` tunnel miễn phí và đặt `XEM20_RELAY_URL` trỏ tới tunnel đó (hoặc đặt `XEM20_RELAY_URL=none` để tắt relay).

### Bật Cloudflare Worker cho Phim4K (không tốn băng thông Render)

Phim4K (`streamvsmov.com`) ngụy trang segment MPEG-TS dưới dạng `.png` có header PNG giả, khiến ExoPlayer/AVPlayer khó phát trực tiếp. Thay vì proxy qua Render, bạn có thể deploy Worker miễn phí tại [`cloudflare-worker/phim4k-proxy.mjs`](cloudflare-worker/phim4k-proxy.mjs):

- **Cách 1 (Dashboard Cloudflare):** Tạo Worker mới → dán toàn bộ nội dung `cloudflare-worker/phim4k-proxy.mjs` → **Deploy** → copy URL `https://...workers.dev`.
- **Cách 2 (Wrangler CLI):**
  ```bash
  cd cloudflare-worker
  npx wrangler deploy
  ```
- Sau đó đặt biến môi trường `PHIM4K_WORKER_URL` trên Render (VD `https://vietstream-phim4k-proxy.<subdomain>.workers.dev`) rồi redeploy/restart service. Worker chỉ cho phép host `vsmov.com` và `streamvsmov.com` (tuỳ chỉnh qua `ALLOWED_HOSTS`).

## 🔌 API của addon (cho dev)

| Endpoint | Mô tả |
|---|---|
| `GET /manifest.json` | Manifest Stremio/Nuvio |
| `GET /stream/movie/{tt…}.json` | Streams cho phim lẻ |
| `GET /stream/series/{tt…}:{season}:{episode}.json` | Streams cho tập phim bộ |
| `GET /stream/movie/kk_{slug}.json` | Stream trực tiếp theo ID nguồn (`kk_`, `x20_`, `op_`, `nc_`, `vn_`, `p4k_`) |
| `GET /catalog/{type}/{catalog}.json` | Catalog (VD `catalog/movie/kkphim-phim-le.json`) |
| `GET /catalog/{type}/{catalog}/genre=X&skip=20.json` | Lọc thể loại / phân trang |
| `GET /catalog/{type}/{catalog}/search=…json` | Tìm kiếm |
| `GET /meta/{type}/{prefix}_{slug}.json` | Chi tiết phim + danh sách tập |

## 🧩 Thêm nguồn mới

Mỗi nguồn là một file trong `src/providers/` kế thừa `BaseProvider`, cài 4 hàm:
`search(q)`, `listCatalog(kind, extra)`, `detail(slug)`, `streamsFromSlug(slug, type, season, episode)`.
Sau đó khai báo trong `src/config.js` (`PROVIDERS`) và `src/manifest.js` (`CATALOG_DEFS`). Xem `kkphim.js` làm mẫu.

## 🩺 Xử lý sự cố

- **Không hiện stream cho phim nào** — kiểm tra máy có truy cập được `phimapi.com`, `phim.nguonc.com` không (DNS/vpn); xem log server.
- **Stream nguồn X hết hoạt động** — các nguồn Việt đổi domain rất thường xuyên; chỉ cần set biến môi trường API URL tương ứng, không phải sửa code.
- **Stream bị 403 khi phát** — addon gửi sẵn `behaviorHints.notWebReady: true` và `behaviorHints.proxyHeaders.request` để client tự gắn `Referer`/`Origin`/`User-Agent`. Nếu player web/ExoPlayer không xử lý được, hãy thử player ngoài (MPV/VLC/FFmpeg) hoặc chuyển sang nguồn khác.
- **Phim bộ nhiều mùa ra sai tập** — addon thử 3 ứng viên khớp tốt nhất theo mùa; một số nguồn đánh số tập liên tục nên có thể lệch, thử stream của nguồn khác.

## ⚠️ Lưu ý

Addon chỉ **tổng hợp và trỏ tới** các API công khai của bên thứ ba, không lưu trữ nội dung nào.
Dành cho mục đích cá nhân và học tập; người dùng tự chịu trách nhiệm khi sử dụng theo quy định địa phương.
