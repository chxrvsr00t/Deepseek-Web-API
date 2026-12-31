<div align="center">

# 🌉 DeepSeek Bridge

**Biến DeepSeek Web Chat thành API chuẩn OpenAI — dùng với OpenCode, Make.com và mọi client tương thích OpenAI.**

Không cần API key chính thức. Bridge dùng phiên đăng nhập web của bạn, tự giải PoW, tự gắn anti-bot token và chuyển đổi tool-call DSML ↔ OpenAI.

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.x-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![OpenAI Compatible](https://img.shields.io/badge/API-OpenAI%20Compatible-10a37f?logo=openai&logoColor=white)](#-api-endpoints)
[![OpenCode](https://img.shields.io/badge/OpenCode-Ready-7c3aed)](https://opencode.ai/)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](#-giấy-phép)

</div>

---

> [!WARNING]
> **Rủi ro khóa tài khoản DeepSeek**
>
> Project này hoạt động bằng cách giả lập client web của DeepSeek với token/cookie phiên đăng nhập của bạn, đồng thời vượt qua các lớp anti-bot (PoW, hCaptcha challenge).
>
> Việc này **trái với Điều khoản sử dụng của DeepSeek**. DeepSeek có thể **tạm khóa hoặc khóa vĩnh viễn tài khoản**, giới hạn IP hoặc chặn phiên của bạn — kể cả khi bạn chỉ dùng cá nhân.
>
> - Chỉ dùng với tài khoản phụ / tài khoản thử nghiệm.
> - Không spam, không dùng cho sản phẩm thương mại, không chia sẻ token ra ngoài.
> - Token và cookie hết hạn thường xuyên; khi bị chặn captcha (mã `40303`) bạn cần làm mới phiên.
> - Bạn tự chịu mọi rủi ro khi sử dụng.

---

## 📖 Mục lục

- [Tính năng](#-tính-năng)
- [Kiến trúc](#-kiến-trúc)
- [Cấu trúc thư mục](#-cấu-trúc-thư-mục)
- [Cài đặt](#-cài-đặt)
- [Cấu hình `.env`](#-cấu-hình-env)
- [Chạy server](#-chạy-server)
- [Sử dụng](#-sử-dụng)
  - [curl](#curl)
  - [OpenCode](#opencode)
  - [Make.com](#makecom)
- [API Endpoints](#-api-endpoints)
- [Xử lý lỗi thường gặp](#-xử-lý-lỗi-thường-gặp)
- [Bảo mật](#-bảo-mật)
- [Giấy phép](#-giấy-phép)

---

## ✨ Tính năng

| | Tính năng | Mô tả |
|---|---|---|
| 🤖 | **OpenAI-compatible** | `POST /v1/chat/completions` hỗ trợ `messages`, `tools`, `stream` (SSE), `deepseek-reasoner` |
| 🧠 | **Thinking mode** | Gửi `"model": "deepseek-reasoner"` hoặc `"thinking": true` để bật suy luận sâu |
| 🛠️ | **Tool calling** | Tự chuyển DSML của DeepSeek web ↔ `tool_calls` chuẩn OpenAI (dùng được với agent OpenCode) |
| ⚡ | **Tự giải PoW** | `DeepSeekHashV1` solved trong Node, không cần browser (~1–2 giây/request) |
| 🛡️ | **Anti-bot tokens** | Tự fetch + cache `x-hif-leim` / `x-hif-dliq` theo TTL |
| 🔁 | **Stateless & song song** | Mỗi request tạo phiên chat mới, prompt mang đủ lịch sử → an toàn khi gọi đồng thời |
| 🔌 | **Make.com ready** | Webhook đơn và batch kèm blueprint mẫu |
| 💓 | **Health check** | `GET /health` trả trạng thái server và phiên upstream |

---

## 🏗️ Kiến trúc

```
OpenCode / Make.com / curl
        │   HTTP (OpenAI format)
        ▼
┌─────────────────────────────────────────────┐
│            server.js  (Express :3000)       │
│  /v1/chat/completions  /webhook/make        │
└────────────────────┬────────────────────────┘
                     │
        ┌────────────┼─────────────┐
        ▼            ▼             ▼
   dsml.js      deepseek.js      pow.js
   DSML ↔       HTTP client +    DeepSeekHashV1
   tool_calls   PoW / HIF / SSE   (dùng ds_worker.js)
                     │
                     ▼
         chat.deepseek.com API
     (Bearer token + cookies + anti-bot headers)
```

**Cách hoạt động ngắn gọn:**

1. Client gửi request theo format OpenAI.
2. `dsml.js` serialize toàn bộ lịch sử hội thoại và schema `tools` thành một prompt.
3. `deepseek.js` tạo phiên chat mới, giải PoW challenge, lấy token anti-bot rồi gọi SSE completion của DeepSeek.
4. Phản hồi được parse (tách `content` / `thinking`), DSML tool-call được đổi ngược sang `tool_calls` chuẩn OpenAI và trả về client.

---

## 📁 Cấu trúc thư mục

```
DeepSeek-Bridge/
├── server.js            # Express server + các endpoint
├── deepseek.js          # Client HTTP tới chat.deepseek.com (PoW, HIF, SSE)
├── dsml.js              # Chuyển đổi DSML ↔ OpenAI tool_calls
├── pow.js               # Trình giải PoW DeepSeekHashV1
├── ds_worker.js         # Worker bundle gốc của DeepSeek (pow.js trích từ đây)
├── .env.example         # Mẫu cấu hình môi trường
├── package.json
├── opencode/
│   └── opencode.json    # Provider + subagent mẫu cho OpenCode
└── make/
    └── blueprint.json   # Blueprint Make.com mẫu
```

---

## 🚀 Cài đặt

### Yêu cầu

- **Node.js ≥ 18** (khuyến nghị 20+)
- Một tài khoản **chat.deepseek.com** đang đăng nhập trên browser

### Các bước

```bash
git clone https://github.com/<your-username>/DeepSeek-Bridge.git
cd DeepSeek-Bridge
npm install
cp .env.example .env
# → điền giá trị thật vào .env (xem phần dưới)
chmod 600 .env
```

---

## ⚙️ Cấu hình `.env`

Mở `chat.deepseek.com` trên browser, nhấn **F12 → Network**, gửi một tin nhắn bất kỳ rồi bắt các request của `/api/v0/chat/completion`:

| Biến | Bắt ở đâu | Ghi chú |
|---|---|---|
| `DEEPSEEK_WEB_TOKEN` | Header `authorization` (bỏ tiền tố `Bearer `) | Token phiên đăng nhập |
| `DS_COOKIES` | Header `cookie` | Copy toàn bộ chuỗi cookie |
| `DS_DEVICE_ID` | Header `x-device-id` | UUID thiết bị |
| `DS_CHAT_SESSION_ID` | URL `/a/chat/s/<id>` | Có thể để trống |
| `DS_SHUMEI_DEVICE_ID` | Cookie `.thumbcache_*` (URL-decode) | Chuỗi base64 |
| `DEEPSEEK_WEB_BASE` | — | Mặc định `https://chat.deepseek.com` |
| `BRIDGE_TOKEN` | Tự sinh: `openssl rand -hex 32` | Client phải gửi kèm khi gọi bridge |
| `PORT` | — | Mặc định `3000` |

Các biến tùy chọn: `DS_HIF_LEIM_URL`, `DS_HIF_DLIQ_URL`, `DS_WORKER_PATH`, `DEBUG_HIF=1`, `DEBUG_STREAM=1` — xem chi tiết trong [`.env.example`](.env.example).

> [!IMPORTANT]
> Token và cookie gắn với phiên browser. Khi bạn logout hoặc phiên hết hạn, cần bắt lại request mới và cập nhật `.env`.

---

## ▶️ Chạy server

```bash
npm start         # chạy thường
npm run dev       # tự reload khi sửa code
```

Kiểm tra server sống:

```bash
curl http://localhost:3000/health
```

---

## 🎯 Sử dụng

### curl

```bash
curl -s http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat",
    "messages": [{"role": "user", "content": "Xin chào!"}]
  }'
```

Bật suy luận sâu:

```json
{ "model": "deepseek-reasoner", "messages": [{ "role": "user", "content": "Giải bài toán..." }] }
```

Stream SSE: thêm `"stream": true` vào body.

### OpenCode

Copy nội dung `opencode/opencode.json` vào `~/.config/opencode/opencode.jsonc` (hoặc gộp vào config hiện có), thay `<BRIDGE_TOKEN trong .env>` bằng `BRIDGE_TOKEN` thật của bạn.

```bash
opencode run -m deepseek/deepseek-chat "Liệt kê file trong /tmp bằng bash"
opencode run -m deepseek/deepseek-reasoner "Phân tích đoạn code này..."
```

Hoặc chọn **DeepSeek Web** trong menu `/models`. Bridge phải đang chạy ở `http://localhost:3000`.

### Make.com

1. Import `make/blueprint.json` (Scenarios → Create new → **Import blueprint**).
2. Thay `<BRIDGE_TOKEN trong .env>` trong module HTTP bằng token thật.
3. Đổi URL `http://localhost:3000/...` thành địa chỉ công khai nếu Make.com chạy trên cloud.

Hoặc gọi thủ công:

```bash
# Một câu hỏi
curl -s -X POST http://localhost:3000/webhook/make \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Tóm tắt REST", "system_prompt": "Trả lời ngắn gọn"}'

# Nhiều câu hỏi (batch)
curl -s -X POST http://localhost:3000/webhook/make/batch \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"items": [{"prompt": "Tóm tắt REST"}, {"prompt": "Tóm tắt GraphQL"}]}'
```

---

## 📡 API Endpoints

| Method | Endpoint | Mô tả |
|---|---|---|
| `POST` | `/v1/chat/completions` | Chuẩn OpenAI: `messages`, `tools`, `stream`, `thinking` |
| `POST` | `/webhook/make` | Một câu hỏi: `{ prompt, system_prompt?, model? }` |
| `POST` | `/webhook/make/batch` | Nhiều câu hỏi: `{ items: [{ prompt, system_prompt? }] }` |
| `GET` | `/health` | Trạng thái server + phiên upstream |

Tất cả endpoint (trừ `/health`) yêu cầu header `Authorization: Bearer <BRIDGE_TOKEN>`.

---

## 🩺 Xử lý lỗi thường gặp

| Lỗi | Nguyên nhân | Cách xử lý |
|---|---|---|
| `INVALID_POW_RESPONSE` | Token/cookie hết hạn hoặc sai | Bắt lại request mới, cập nhật `.env` |
| `invalid message id` | Lịch sử phiên lệch | Bridge tự đồng bộ lại 1 lần; nếu vẫn lỗi, xóa `DS_CHAT_SESSION_ID` |
| `40303 CHALLENGE_REQUIRED` | DeepSeek yêu cầu captcha (thiếu anti-bot token / bị chặn) | Kiểm tra mạng, giảm tần suất, làm mới phiên; có thể phải đăng nhập lại |
| `40304 CHALLENGE_FAILED` | Captcha không hợp lệ / hết hạn | Thử lại sau; tránh gọi quá nhanh |
| `unauthorized` (401) | Sai `BRIDGE_TOKEN` | Kiểm tra header `Authorization` của client |

---

## 🔒 Bảo mật

- **Không bao giờ commit `.env`** — file đã nằm trong `.gitignore`.
- Không đưa `BRIDGE_TOKEN`, token DeepSeek hoặc cookie vào issue, screenshot, log hay chat công khai.
- Nếu lộ token: đổi `BRIDGE_TOKEN`, đăng xuất khỏi DeepSeek để hủy phiên cũ rồi đăng nhập lại.
- Server chỉ nên nghe trên máy local (`127.0.0.1`). Nếu cần mở ra ngoài, hãy đặt sau reverse proxy có HTTPS và xác thực.
- `chmod 600 .env` để giới hạn quyền đọc file cấu hình.

---

## 📝 Giấy phép

MIT — xem chi tiết khi tạo repository trên GitHub. Dùng cho mục đích học tập và nghiên cứu cá nhân.

<div align="center">

Made with ❤️ for the OpenCode community

</div>
