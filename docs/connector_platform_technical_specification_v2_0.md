# CONNECTOR PLATFORM TECHNICAL SPECIFICATION V2.0

* **Version:** 2.0 (Merged & Synchronized Baseline)

* **Date:** 17/12/2026

* **Status:** Execution-Ready PoC & Antigravity Implementation Baseline

* **Architecture Style:** Modular Monolith (13 Core Modules) • Multi-tenant (RLS) • Event-Driven (At-Least-Once + Idempotent) • Resource-Constrained VM Optimized

## 1. Executive Summary

Connector Platform là một Integration Service độc lập (API + Webhook Ingress + Developer/Ops Console), hoạt động hoàn toàn tách biệt với các hệ thống downstream như CRM, ERP hoặc AI Agent SaaS. Hệ thống đóng vai trò làm lớp đệm chuẩn hóa giữa các nhà cung cấp bên ngoài (Zalo OA, Facebook Fanpage, TikTok for Business) và các Consumer ứng dụng nội bộ. Bất kỳ hệ thống CRM nào trong kiến trúc này chỉ đơn thuần đóng vai trò là một Consumer đăng ký nhận Event qua Webhook và phát lệnh gửi Outbound Command qua REST API chuẩn hóa.

### Ranh giới tài khoản Doanh nghiệp (Business) vs. Cá nhân (Personal) & Tuân thủ Pháp lý `[CONFIRMED]`

* **Tài khoản Doanh nghiệp (Business Accounts):** Zalo OA, Facebook Fanpage, TikTok for Business là phạm vi tích hợp chính thống thông qua Open API và Webhook chuẩn, được bảo vệ bằng cơ chế mã hóa và chữ ký số xác thực.

* **Tài khoản Cá nhân (Personal Accounts):** Zalo cá nhân, Facebook cá nhân, TikTok cá nhân tuyệt đối KHÔNG có Open API chính thức cho bên thứ ba. Hệ thống tuân thủ nghiêm ngặt Luật Bảo vệ dữ liệu cá nhân (Nghị định 13/2023/NĐ-CP & Luật số 91/2025/QH15 có hiệu lực từ 01/01/2026) và điều khoản dịch vụ của nền tảng: nghiêm cấm sử dụng Web Scraping, Browser Automation giả lập người dùng hoặc Reverse-Engineered Private APIs.

* **Cơ chế Thu thập Bán thủ công (Semi-Manual Ingestion - `MANUAL_CAPTURE`) `[PROPOSED]`:** Đối với khách hàng tiềm năng hoặc trao đổi phát sinh qua tài khoản cá nhân của nhân viên bán hàng/điểm chạm offline, hệ thống hỗ trợ luồng nạp dữ liệu có kiểm soát thông qua Quick Capture Form hoặc Dán ảnh chụp màn hình (Paste Screenshot + OCR/LLM trích xuất cấu trúc). Nhân viên bán hàng bắt buộc phải xác nhận (Review & Confirm) trước khi lưu. Nguồn dữ liệu được gắn nhãn minh bạch `source_type = MANUAL_CAPTURE`, định danh người nạp `captured_by`, thời điểm `captured_at`, và tuân thủ nghiêm ngặt quy tắc Anti-False-Merge.

Tài liệu đặc tả kỹ thuật này áp dụng 3 tag định danh xuyên suốt:

* `[CONFIRMED]`: Kiến trúc, tài nguyên hạ tầng hiện hữu, hoặc hành vi kỹ thuật đã được kiểm chứng và khóa thiết kế.

* `[PROPOSED]`: Đề xuất kỹ thuật cho giai đoạn PoC/MVP nhằm tối ưu hóa tải, chi phí và độ an toàn vận hành.

* `[PENDING_VERIFICATION]`: Phụ thuộc vào kết quả phê duyệt App Review, loại tài khoản doanh nghiệp thực tế hoặc chính sách thay đổi từ phía đối tác nền tảng (Zalo, Meta, TikTok).

Nâng cấp trọng tâm từ V1 lên V2.0 bao gồm:

* Khóa chặt mục tiêu hạ tầng trên môi trường hạn chế tài nguyên: Oracle Cloud Always Free VM (1 OCPU, 1 GB RAM, Singapore) kết hợp Supabase Managed PostgreSQL/Queue và Vercel Edge Hosting.

* Phân tách mạch lạc giữa 13 Logical Modules trong mã nguồn và 3 Runtime Node.js Processes trên VM để kiểm soát trần bộ nhớ dưới 600 MB.

* Chuẩn hóa Canonical Data Model với 16 thực thể hoàn chỉnh (xem thêm `OQ-07` về thực tế 17 bảng + `tenant_api_keys`), kèm ràng buộc toàn vẹn, chính sách bảo vệ danh tính (Anti-False-Merge Contact Resolution), và Row-Level Security (PostgreSQL RLS + `FORCE ROW LEVEL SECURITY`).

* Bổ sung đặc tả 9 màn hình quản trị trên Connector Console phục vụ Developer & Ops, cổng quản trị `/admin` **chỉ dành riêng cho vai trò `SysAdmin`** (ẩn hoàn toàn khỏi mọi trang nghiệp vụ), mô hình phân quyền 2 lớp (RBAC), Scenario Catalog 12 kịch bản có định lượng, kế hoạch triển khai 9 Phase tuần tự, và Antigravity Master Prompt ngăn chặn mã hóa sai lệch kiến trúc.

## 2. Product Scope & Demo Objectives

### 2.1 Mục tiêu PoC (8 Proof-of-Concept Objectives)

1. Ingest sự kiện từ nhiều Provider qua Webhook với khả năng xác thực chữ ký số nguyên vẹn (Raw Cryptographic Signature Verification).

2. Tách biệt hoàn toàn luồng tiếp nhận (Ingestion) và luồng xử lý (Processing) thông qua cơ chế hàng đợi bất đồng bộ.

3. Chuẩn hóa cấu trúc dữ liệu không đồng nhất từ các Provider về một Canonical Data Model duy nhất (Events, Contacts, Leads, Messages).

4. Thực thi cơ chế Deduplication hai lớp và bảo đảm tính lũy thừa (Idempotency) tuyệt đối cho toàn bộ pipeline.

5. Cung cấp API Outbound Command cho phép Consumer gửi tin nhắn phản hồi qua Provider với cơ chế kiểm soát lỗi và timeout không rõ ràng (Ambiguous Timeout).

6. Phân phối sự kiện chuẩn hóa tới Demo CRM qua Webhook bảo mật bằng chữ ký số HMAC-SHA256.

7. Vận hành Developer/Ops Console độc lập cung cấp khả năng quan sát trực quan (Dead Letter Queue, Event Raw vs Canonical, System Metrics).

8. Thực thi ổn định trên hạ tầng VM 1 OCPU / 1 GB RAM mà không xảy ra tình trạng thiếu hụt bộ nhớ (Out-Of-Memory Killer).

### 2.2 Phân loại phạm vi kiểm thử Provider

Hệ thống phân định 3 trạng thái triển khai tích hợp nhằm bảo đảm tính trung thực kỹ thuật:

* `REAL_PROVIDER`: Kết nối trực tiếp với môi trường thử nghiệm hoặc tài khoản chính thức đã được cấp quyền API hợp lệ từ nền tảng.

* `SIMULATED`: Giả lập dữ liệu payload, chữ ký bảo mật và chu kỳ phản hồi thông qua Provider Simulator nội bộ khi chưa có tài khoản doanh nghiệp xác thực hoặc App Review.

* `PENDING_PERMISSION`: Chức năng đã được thiết kế hoàn chỉnh mã nguồn và hợp đồng API, nhưng bị khóa sau Capability Guard cho đến khi có bằng chứng tài khoản thực tế.

| Provider | Chức năng kiểm thử | Loại kết nối PoC | Cơ chế tiếp nhận | 
| ----- | ----- | ----- | ----- | 
| **Zalo OA** | Inbound Text/Image Message, Follow Event, Outbound CS Reply | `REAL_PROVIDER` / `SIMULATED` | Webhook HTTP POST (Signature: SHA256 MAC) | 
| **Facebook Fanpage** | Inbound Messenger Text, Lead Ads Generation | `SIMULATED` / `PENDING_PERMISSION` | Webhook HTTP POST (Signature: `X-Hub-Signature-256`) | 
| **TikTok Business** | Lead Generation Event | `SIMULATED` / `PENDING_PERMISSION` | Hybrid: Webhook (nếu hỗ trợ) hoặc Polling Cursor | 

### 2.3 Giới hạn phạm vi & Tuân thủ kỹ thuật (Explicit Non-Goals)

* Tuyệt đối không sử dụng kỹ thuật Web Scraping, Browser Automation (Puppeteer/Playwright) hoặc Reverse-Engineered Private APIs.

* Tuyệt đối không can thiệp, không đọc và không hỗ trợ tin nhắn từ tài khoản người dùng cá nhân (Zalo cá nhân, Facebook cá nhân).

* Không xây dựng giao diện nghiệp vụ CRM, Kanban Lead, Ticket Helpdesk hoặc Quản lý nhân viên bán hàng bên trong Connector Platform.

* Không cam kết chuyển phát Exactly-Once Delivery ở tầng mạng; toàn bộ hệ thống tuân thủ mô hình At-Least-Once Delivery kết hợp Idempotency xử lý ở tầng ứng dụng và cơ sở dữ liệu.

* **Quy định xử lý dữ liệu từ kênh cá nhân qua Semi-Manual Ingestion `[CONFIRMED]`:** Không thực hiện can thiệp kỹ thuật tự động vào thiết bị hay phiên làm việc cá nhân của nhân sự. Mọi tương tác chuyển dịch vào hệ thống phải do người dùng chủ động nạp qua luồng `MANUAL_CAPTURE` có kiểm chứng.

## 3. System Architecture

### 3.1 Logical Architecture

Kiến trúc tổng thể được phân định thành 4 phân tầng độc lập:

1. **External Providers Layer:** Zalo Open Platform, Meta Graph API, TikTok for Business API.

2. **Connector Platform (Modular Monolith):** Đóng gói toàn bộ 13 module chức năng trong một monorepo, chia tách boundary bằng TypeScript interfaces nội bộ.

3. **Managed Data & Queue Layer:** Supabase PostgreSQL (lưu trữ Canonical Data, Auditing, và Queue transactional `pgmq`), Cloudflare / Supabase Storage.

4. **Consumers Layer:** Demo CRM, Hệ thống ERP bên ngoài hoặc AI Automation Agents kết nối qua Outbound Webhooks và REST API.

```
+---------------------------------------------------------------------------------------+
|                                EXTERNAL PROVIDERS                                     |
|           Zalo OA v3.0         |       Meta Graph API       |   TikTok Business API   |
+---------------------------------------------------------------------------------------+
                                              | (Inbound Webhook / OAuth Flow)
                                              v
+---------------------------------------------------------------------------------------+
|                         CONNECTOR PLATFORM (MODULAR MONOLITH)                         |
|                                                                                       |
|  [apps/webhook-gateway]                                                               |
|  Raw Body Buffer -> HMAC Verification -> Raw Event Ingest (DB) -> Enqueue Job         |
|                                              |                                        |
|  [packages/queue (pgmq)] --------------------+                                        |
|                                              v                                        |
|  [apps/worker (Concurrency = 1)]                                                      |
|  Worker Loop -> Dequeue -> Deduplication Check -> Normalize Engine                    |
|                          -> Canonical DB Transaction + Outbox Pattern                 |
|                          -> Event Dispatcher -> Consumer Webhook Delivery             |
|                                                                                       |
|  [apps/api]                                                                           |
|  REST API /v1 -> Connection Mgmt -> Outbound Command Handler -> Provider Adapter      |
+---------------------------------------------------------------------------------------+
                               |                                         |
     (PostgreSQL Protocol)     v                                         v (HTTP Outbound)
+-----------------------------------------------+     +---------------------------------+
|          MANAGED INFRASTRUCTURE               |     |            CONSUMERS            |
|  Supabase PostgreSQL (Canonical DB + RLS)     |     |  Demo CRM / External SaaS       |
|  Queue Tables (`pgmq` / transactional)        |     |  Outbound Webhook Listener      |
+-----------------------------------------------+     +---------------------------------+

```

### 3.2 Logical Modules vs. Runtime Processes

Để bảo đảm vận hành ổn định trên máy chủ Oracle Cloud 1 OCPU và 1 GB RAM, toàn bộ 13 Logical Modules được tổ chức dưới dạng Modular Monolith (1 Codebase, gói gọn trong các packages nội bộ) và ánh xạ thành 3 Runtime Processes được giám sát bởi Systemd:

1. **Process `connector-server` (Gộp Webhook Gateway và REST API Server):**

   * Thực thi bằng Fastify framework trên Node.js LTS.

   * Lắng nghe trên cổng nội bộ `3000`. Cấu hình giới hạn bộ nhớ: `--max-old-space-size=300`.

   * Đảm nhiệm: Webhook Gateway Ingress, Authentication, Connection Management, API Layer, Outbound Command Ingestion.

2. **Process `connector-worker`:**

   * Chạy vòng lặp worker xử lý bất đồng bộ từ hàng đợi. Concurrency cố định = `1`.

   * Cấu hình giới hạn bộ nhớ: `--max-old-space-size=256`.

   * Đảm nhiệm: Dequeue, Normalization Engine, Deduplication Logic, Canonical Data Persistence, Event Dispatcher, Outbound Webhook Delivery.

3. **Process `connector-console` (Edge / Serverless trên Vercel):**

   * Ứng dụng Next.js đóng vai trò Developer Portal & Ops Dashboard.

   * Hoạt động độc lập, không tiêu tốn RAM hay OCPU của máy chủ Oracle Cloud.

### 3.3 End-to-End Processing Pipeline

Quy trình xử lý một sự kiện tiếp nhận từ bên ngoài diễn ra theo chuỗi bất biến sau:

1. External Provider gửi Webhook request tới Webhook Gateway.

2. Webhook Gateway chụp raw byte stream để xác thực chữ ký (HMAC/SHA256). Nếu chữ ký không hợp lệ, lập tức trả về HTTP `401`/`403` và dừng xử lý.

3. Ghi nhận payload gốc vào bảng `provider_events` với trạng thái `pending` và đẩy message ID vào hàng đợi `pgmq`.

4. Webhook Gateway phản hồi HTTP `200 OK` cho Provider trong thời gian dưới 500ms.

5. `connector-worker` lấy job từ hàng đợi, kích hoạt kiểm tra Idempotency hai lớp qua bảng `provider_events` và `canonical_events`.

6. Thực thi hàm `normalizeEvent()` của Adapter tương ứng để biến đổi dữ liệu thành Canonical Format.

7. Mở một Database Transaction: Lưu trữ Canonical Entities (`contacts`, `conversations`, `messages`, `leads`), cập nhật trạng thái `provider_events` thành `processed`, và ghi bản ghi vào bảng Outbox `webhook_deliveries`.

8. Event Dispatcher đọc từ Outbox, tính toán chữ ký HMAC cho Consumer và phát HTTP POST tới webhook endpoint của Demo CRM.

## 4. Deployment Architecture

### 4.1 Topology hạ tầng

* **Oracle Cloud Always Free VM:**

  * Cấu hình: 1 OCPU (x86_64), 1 GB RAM vật lý, 47 GB Boot Volume, hệ điều hành Ubuntu 24.04 LTS. Vị trí đặt máy chủ: Singapore Region.

  * Phân bổ vai trò: Chạy Caddy Reverse Proxy (tự động cấp TLS Let's Encrypt), Systemd services điều phối `connector-server` và `connector-worker`.

* **Supabase Cloud (Managed):**

  * Cung cấp PostgreSQL 15+, hệ thống phân quyền Row-Level Security, extensions `pgcrypto`, `pgmq` hoặc schema queue transactional thuần.

* **Vercel Cloud:**

  * Triển khai Connector Console (Next.js) và Demo CRM độc lập.

* **GitHub Repository & Actions:**

  * Lưu trữ monorepo mã nguồn, thực thi linting, type-checking, automated unit tests, và build production bundle (JavaScript thuần đã transpile). Deploy qua SSH vào Oracle VM.

```
       +-------------------------------------------------------+
       |               Cloudflare DNS / TLS                    |
       +-------------------------------------------------------+
                |                                      |
                v                                      v
+-------------------------------+      +-------------------------------+
|     Vercel Edge Network       |      |     Oracle Cloud VM (1GB RAM) |
|  - Connector Console (Next.js)|      |  - Caddy Reverse Proxy (TLS)  |
|  - Demo CRM App               |      |  - connector-server (Port 3000|
+-------------------------------+      |  - connector-worker (Internal)|
                |                      +-------------------------------+
                |                                      |
                +-------------------+------------------+
                                    |
                                    v
       +-------------------------------------------------------+
       |           Supabase Managed PostgreSQL / Queue         |
       |      - Canonical Entities with Row-Level Security     |
       |      - Transactional Outbox & Queue Tables            |
       +-------------------------------------------------------+

```

### 4.2 Quy tắc vận hành trên môi trường hạn chế tài nguyên (Resource Budget Rules)

Để ngăn chặn hoàn toàn hiện tượng OOM Crash trên môi trường 1 GB RAM, việc tuân thủ các chỉ tiêu sau là bắt buộc:

* Tuyệt đối không cài đặt PostgreSQL, MySQL, Redis, Docker Swarm hoặc Kubernetes cục bộ trên VM. Toàn bộ cơ sở dữ liệu và hàng đợi phải ủy quyền cho Supabase Managed Services.

* Nghiêm cấm chạy lệnh `npm run build`, `next build` hoặc `tsc` trực tiếp trên VM. Quá trình biên dịch mã nguồn phải được thực hiện hoàn toàn trên GitHub Actions Runners; máy chủ chỉ nhận artifact mã nguồn đã biên dịch sẵn.

* Thiết lập phân bổ trần bộ nhớ Node.js thông qua cờ V8:

  * `connector-server`: `--max-old-space-size=300` (Giới hạn tối đa 300 MB).

  * `connector-worker`: `--max-old-space-size=256` (Giới hạn tối đa 256 MB).

  * Bộ nhớ còn lại (\~450 MB) dành riêng cho Linux Kernel, Systemd, Caddy Reverse Proxy, và đệm trang I/O.

* Thiết lập tập tin Swap vật lý kích thước 2 GB trên SSD để giảm thiểu rủi ro OOM Killer khi bộ nhớ tăng đột biến trong thời gian ngắn.

* Concurrency của worker process cố định ở mức `1` tại giai đoạn PoC.

* Cấu hình kích thước tối đa cho payload inbound tại Caddy và Webhook Gateway là `1 MB`. Thiết lập timeout inbound là `10 giây`, outbound là `15 giây`.

* Bắt buộc tích hợp Endpoint kiểm tra sức khỏe hệ thống: `/healthz` (Liveness) và `/readyz` (Readiness kiểm tra kết nối Supabase).

* Triển khai xoay vòng log hệ thống bằng công cụ `logrotate` trên Ubuntu với dung lượng tối đa 50 MB, nén và lưu giữ không quá 3 chu kỳ.

## 5. Provider Capability Matrix

Trạng thái khả thi của từng chức năng trên mỗi Provider được chuẩn hóa theo 5 định danh kỹ thuật: `supported` (Đã xác minh và hỗ trợ), `unsupported` (Nền tảng không cung cấp API), `requires_review` (Yêu cầu xét duyệt ứng dụng chính thức), `requires_account_type` (Đòi hỏi loại tài khoản doanh nghiệp xác minh), `unknown` (Chưa đủ tài liệu để xác định).

| Provider | Khả năng kỹ thuật | Trạng thái kỹ thuật | Trạng thái PoC | Giao thức / API Endpoint | Yêu cầu quyền & Loại tài khoản | 
| ----- | ----- | ----- | ----- | ----- | ----- | 
| **Zalo OA** | Inbound Text/Image Message | `supported` | `REAL_PROVIDER` / `SIMULATED` | Webhook Event: `user_send_text`, `user_send_image` | OA Test kỹ thuật hoặc OA Doanh nghiệp xác thực; App liên kết OA | 
| **Zalo OA** | User Follow / Unfollow | `supported` | `REAL_PROVIDER` / `SIMULATED` | Webhook Event: `follow`, `unfollow` | Quyền truy cập thông tin OA cơ bản | 
| **Zalo OA** | Outbound CS Message Reply | `supported` | `REAL_PROVIDER` / `SIMULATED` | `POST https://openapi.zalo.me/v3.0/oa/message/cs` | Token OA hợp lệ; Người dùng phải tương tác trong cửa sổ 48h | 
| **Zalo OA** | OAuth Token Refresh Rotation | `supported` | `CONFIRMED` | `POST https://oauth.zalo.me/v4/oa/access_token` | `refresh_token` sử dụng một lần (Single-use rotation, TTL 3 tháng) | 
| **Facebook** | Inbound Messenger Message | `requires_review` | `SIMULATED` / `PENDING_PERMISSION` | Graph API Webhook: `messages`, `messaging_postbacks` | Page Access Token, quyền `pages_messaging`. Dev Mode chỉ nhận từ App Testers | 
| **Facebook** | Outbound Messenger Message | `requires_review` | `SIMULATED` / `PENDING_PERMISSION` | `POST https://graph.facebook.com/v19.0/me/messages` | Quyền `pages_messaging`. Phải tuân thủ cửa sổ phản hồi 24 giờ | 
| **Facebook** | Lead Ads Ingest | `requires_review` | `SIMULATED` / `PENDING_PERMISSION` | Webhook: `leadgen` -> `GET https://graph.facebook.com/v19.0/{leadgen_id}` | Quyền `leads_retrieval`, `pages_manage_metadata`. Cần Business Verification | 
| **TikTok** | Lead Generation Webhook | `requires_account_type` | `PENDING_PERMISSION` | Webhook: TikTok Event Callback Service | TikTok for Business Developer App, quyền `lead.generation.read` | 
| **TikTok** | Lead Retrieval API (Polling) | `supported` | `SIMULATED` / `PENDING_PERMISSION` | `POST https://business-api.tiktok.com/open_api/v1.3/page/lead/task/download/` | Advertiser Account ID, Access Token được ủy quyền chiến dịch Lead | 

**Hồ sơ xác minh tuân thủ (Verification Dossier):** Một tính năng chỉ được chuyển trạng thái sang `supported` khi hệ thống thu thập đủ: (1) Đường dẫn tài liệu Open API chính thức của nhà cung cấp, (2) Danh sách quyền hạn Scope đã cấp trên Developer Portal, (3) Bản ghi Raw Log phản hồi thành công từ môi trường kiểm thử thực tế.

### Ghi chú kỹ thuật & Tiêu chuẩn QC từng nền tảng Business `[CONFIRMED]`

* **Zalo OA v3.0 / v4:** Webhook URL bắt buộc sử dụng giao thức HTTPS chuẩn qua port 443 (Zalo không gửi tới domain có chứa cổng dạng `host:port`). Gateway bắt buộc phản hồi HTTP `200 OK` trong vòng `<= 2 giây`. Chu kỳ retry tự động của Zalo khi lỗi: `30s, 5m, 15m, 30m, 1h` (kèm trường `num_retry` trong payload). Xác thực chữ ký số bằng thuật toán MAC SHA256 trên chuỗi byte thô. `refresh_token` sử dụng một lần (Single-use rotation) có thời hạn 3 tháng, yêu cầu khóa giao dịch `pg_advisory_xact_lock` để tránh race condition.

* **Facebook Fanpage (Meta Graph API):** Webhook Ingress bắt buộc xử lý xác thực ban đầu (Challenge Verification) qua HTTP `GET` với các query parameters `hub.mode=subscribe`, `hub.verify_token` và trả về chuỗi `hub.challenge`. Sự kiện Inbound xác thực chữ ký `X-Hub-Signature-256` trên raw byte stream. Đối với Lead Ads, webhook chỉ gửi notification chứa `leadgen_id`; hệ thống phải gọi `GET /{leadgen_id}` để lấy chi tiết câu trả lời biểu mẫu (lưu ý: Meta lưu trữ dữ liệu Lead tối đa **90 ngày**). Ứng dụng ở Development Mode chỉ gửi được dữ liệu người dùng nằm trong danh sách App Testers/Developers. Mọi yêu cầu API đều phải chỉ định phiên bản Graph API cố định (ví dụ `v19.0` hoặc phiên bản hiện hành được ghim).

* **TikTok for Business:** Vận hành theo mô hình Hybrid. Webhook được ưu tiên khi được cấp quyền ứng dụng chính thức; đồng thời duy trì Polling Cursor thông qua bảng `sync_cursors` với quyền `lead.generation.read`. Phải xử lý triệt để Rate Limits, phân trang, và vòng đời tải tệp Lead bất đồng bộ (Lead Task Download API).

## 6. Core Modules & Responsibilities

13 Logical Modules trong kiến trúc Modular Monolith được quy định trách nhiệm và ranh giới cách ly lỗi như sau:

| STT | Logical Module | Trách nhiệm logic | Inputs / Outputs | Runtime Owner | Ranh giới cách ly lỗi | 
| ----- | ----- | ----- | ----- | ----- | ----- | 
| 1 | **Provider Adapters** | Hiện thực hóa biến đổi giao thức, kiểm tra chữ ký số riêng biệt của từng Provider, chuyển đổi cấu trúc dữ liệu sang Canonical Envelope. | In: Raw HTTP Request, Adapter Context  Out: Verified Events, Standard Commands | Shared Package (`packages/connectors` — xem `OQ-09`) | Lỗi xử lý ngoại lệ trong từng adapter không làm sập gateway hoặc các adapter khác. | 
| 2 | **Auth & Connection** | Quản lý vòng đời OAuth, lưu trữ thông tin ủy quyền, cơ chế xoay vòng Refresh Token đơn kỳ với Database Advisory Lock. | In: Auth Codes, Connection ID  Out: Active Tokens, Connection States | `connector-server` | Lỗi token của một kết nối chuyển trạng thái kết nối sang `degraded`, không ảnh hưởng tenant khác. | 
| 3 | **Webhook Gateway** | Tiếp nhận luồng byte thô từ các Webhook HTTP, gọi Adapter tương ứng để thẩm định tính toàn vẹn chữ ký số. | In: HTTP Raw Streams, Headers  Out: HTTP 200/401/403, Raw Events | `connector-server` | Xử lý hoàn toàn trong bộ nhớ đệm tạm thời, timeout sau 10 giây nếu Provider treo kết nối. | 
| 4 | **API Layer** | Cung cấp REST API chuẩn cho Consumer và Console quản trị: CRUD Connections, Replay DLQ, Outbound Messages. | In: HTTP Requests kèm API Key  Out: JSON Responses, Enqueued Commands | `connector-server` | Tách biệt hoàn toàn luồng I/O với Worker, bảo vệ bằng Rate Limiter theo Tenant ID. | 
| 5 | **Event Ingestion** | Lưu trữ bất biến toàn bộ sự kiện thô vào bảng `provider_events` trước khi đưa vào hàng đợi xử lý. | In: Raw JSON Body, Headers  Out: `provider_events` record, Queue Job ID | `connector-server` | Nếu lưu trữ Database thất bại, trả về HTTP 503 để kích hoạt cơ chế retry của Provider. | 
| 6 | **Queue Management** | Giao diện trừu tượng hóa tương tác hàng đợi (Supabase `pgmq` hoặc Transactional Queue Tables). | In: Job Payload, Delay, Priority  Out: Dequeued Job, Acknowledgment | Shared Package (`packages/queue`) | Cơ chế Visibility Timeout ngăn ngừa một job bị xử lý đồng thời bởi nhiều chu kỳ worker. | 
| 7 | **Worker Core** | Điều phối vòng lặp tiêu thụ message từ queue, quản lý chu kỳ kiểm tra tính lũy thừa, chuẩn hóa và phân phối. | In: Queue Message  Out: Processed Status, DLQ Routing | `connector-worker` | Xử lý đơn luồng (`concurrency=1`), tự cô lập ngoại lệ từng job để duy trì vòng lặp hoạt động. | 
| 8 | **Normalization Engine** | Ánh xạ cấu trúc dữ liệu dị biệt từ JSON của bên thứ ba sang Canonical Entities (`contacts`, `messages`, `leads`). | In: Raw Provider Payload  Out: Typed Canonical Entities | `connector-worker` | Schema validation sử dụng Zod; dữ liệu sai định dạng bị chuyển thẳng vào DLQ. | 
| 9 | **Deduplication Engine** | Đảm bảo tính lũy thừa 2 tầng: kiểm tra dấu vân tay số SHA-256 ở tầng Ingestion và Unique Constraints ở tầng DB. | In: Deduplication Keys, Hashes  Out: Duplicate Boolean Flag | `connector-worker` | Các bản tin trùng lặp lập tức được xác nhận (Ack) và bỏ qua an toàn mà không ghi đè DB. | 
| 10 | **Canonical Repo** | Quản trị giao tiếp dữ liệu nghiệp vụ, thực thi Row-Level Security theo Tenant ID trong mọi truy vấn SQL. | In: Canonical Objects, Context  Out: Persistent Rows in Supabase | Shared Package (`packages/database`) | Ràng buộc Foreign Key và Unique Constraints cấp độ cơ sở dữ liệu bảo đảm toàn vẹn thông tin. | 
| 11 | **Event Dispatcher** | Đọc sự kiện chuẩn hóa từ Transactional Outbox, tính toán HMAC và phân phối Webhook tới Consumer. | In: Outbox Records, Subscription URLs  Out: HTTP Post, Delivery Logs | `connector-worker` | Thực hiện Retry có giãn cách thuật toán số mũ (Exponential Backoff); bảo vệ Consumer khỏi nghẽn. | 
| 12 | **Outbound Command** | Nhận yêu cầu gửi tin từ Consumer, kiểm tra cửa sổ gửi tin của Provider, phân bổ tới Adapter để gọi API đối tác. | In: Outbound Message Payload  Out: Provider Message ID, HTTP Status | `connector-server` | Quản lý trạng thái Ambiguous Timeout, không bao giờ tự ý retry mù quáng làm trùng tin nhắn. | 
| 13 | **Audit & Observability** | Thu thập log có cấu trúc (Structured JSON), vết kiểm toán vận hành (Audit Logs) và thống kê chỉ số sức khỏe. | In: Log Events, Execution Spans  Out: App Metrics, Console Log Views | Shared Package (`packages/observability`) | Vận hành trên bộ nhớ đệm cục bộ, không gây nghẽn luồng xử lý chính. | 

### 6.1 TypeScript Adapter Interface Contract

```
// packages/connectors/src/types.ts
export interface ConnectorAdapter {
  readonly provider: 'zalo' | 'facebook' | 'tiktok';

  verifyWebhook(rawBody: Buffer, headers: Record<string, string>, secret: string): Promise<boolean>;

  parseWebhook(rawBody: Buffer, headers: Record<string, string>): Promise<ParsedWebhookPayload>;

  normalizeEvent(rawEvent: ProviderEventRecord): Promise<CanonicalEventEnvelope>;

  sendMessage(
    credentials: DecryptedCredentials,
    recipientId: string,
    message: OutboundMessagePayload
  ): Promise<ProviderSendResult>;

  pollSync?(
    credentials: DecryptedCredentials,
    cursor: string | null
  ): Promise<PollResult>;

  getCapabilities(): ProviderCapabilityReport;
}

```

## 7. Canonical Data Model & ERD

### 7.1 Entity-Relationship Diagram (ERD)

```
[tenants] 1---N [connections] 1---1 [connection_credentials]
    |                  |
    |                  +---N [channel_identities] N---1 [contacts]
    |                  |                                   |
    |                  +---N [conversations] 1---N [messages] 1---N [attachments]
    |                  |           |
    |                  |           +---N [leads]
    |                  |
    |                  +---N [provider_events]
    |                  +---N [sync_cursors]
    |
    +---N [canonical_events]
    +---N [webhook_subscriptions] 1---N [webhook_deliveries]
    +---N [outbound_commands]
    +---N [dead_letter_jobs]
    +---N [audit_logs]

```

### 7.2 Chi tiết Schema cho 16 thực thể cốt lõi

```
-- Kích hoạt extensions cần thiết
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. tenants
CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. connections
CREATE TABLE connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    provider VARCHAR(50) NOT NULL, -- 'zalo' | 'facebook' | 'tiktok'
    account_identifier VARCHAR(255) NOT NULL, -- e.g., OA ID, Page ID, Advertiser ID
    status VARCHAR(50) NOT NULL DEFAULT 'active', -- 'active' | 'degraded' | 'reauthorization_required' | 'disconnected'
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_provider_account UNIQUE (tenant_id, provider, account_identifier)
);

-- 2b. connection_credentials (Tách biệt bảo mật, mã hóa AES-256-GCM)
CREATE TABLE connection_credentials (
    connection_id UUID PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    encrypted_access_token TEXT NOT NULL,
    encrypted_refresh_token TEXT,
    token_expires_at TIMESTAMPTZ,
    encrypted_webhook_secret TEXT,
    encryption_key_version VARCHAR(32) NOT NULL DEFAULT 'v1',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. contacts
CREATE TABLE contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    primary_phone VARCHAR(50),
    primary_email VARCHAR(255),
    display_name VARCHAR(255),
    verified_attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. channel_identities (Bảo vệ danh tính chống gộp sai)
CREATE TABLE channel_identities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
    provider_user_id VARCHAR(255) NOT NULL,
    profile_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_connection_provider_user UNIQUE (connection_id, provider_user_id)
);

-- 5. conversations
CREATE TABLE conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    channel_identity_id UUID NOT NULL REFERENCES channel_identities(id) ON DELETE RESTRICT,
    provider_conversation_id VARCHAR(255) NOT NULL,
    last_message_at TIMESTAMPTZ,
    status VARCHAR(50) NOT NULL DEFAULT 'open',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_connection_provider_conv UNIQUE (connection_id, provider_conversation_id)
);

-- 6. messages
CREATE TABLE messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_type VARCHAR(20) NOT NULL, -- 'contact' | 'business' | 'system'
    provider_message_id VARCHAR(255),
    direction VARCHAR(20) NOT NULL, -- 'inbound' | 'outbound'
    content_text TEXT,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    sent_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_conversation_provider_msg UNIQUE (conversation_id, provider_message_id)
);

-- 7. attachments
CREATE TABLE attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    type VARCHAR(50) NOT NULL, -- 'image' | 'file' | 'audio' | 'video'
    url TEXT NOT NULL,
    mime_type VARCHAR(100),
    size_bytes BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. leads
CREATE TABLE leads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    channel_identity_id UUID REFERENCES channel_identities(id) ON DELETE SET NULL,
    form_id VARCHAR(255),
    provider_lead_id VARCHAR(255) NOT NULL,
    lead_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    submitted_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_connection_provider_lead UNIQUE (connection_id, provider_lead_id)
);

-- 9. provider_events (Bất biến, lưu trữ Raw Ingestion)
CREATE TABLE provider_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID REFERENCES connections(id) ON DELETE SET NULL,
    provider VARCHAR(50) NOT NULL,
    provider_event_id VARCHAR(255),
    idempotency_fingerprint VARCHAR(64) NOT NULL, -- SHA-256(provider + raw_body)
    raw_payload JSONB NOT NULL,
    headers JSONB NOT NULL DEFAULT '{}'::jsonb,
    signature_status VARCHAR(50) NOT NULL, -- 'valid' | 'invalid' | 'skipped'
    status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending' | 'processed' | 'failed'
    schema_version VARCHAR(20) NOT NULL DEFAULT '2.0',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_fingerprint UNIQUE (tenant_id, idempotency_fingerprint)
);

-- 10. canonical_events (Đã chuẩn hóa, dùng làm Event Log)
CREATE TABLE canonical_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    event_type VARCHAR(100) NOT NULL, -- 'message.received' | 'lead.created' | 'contact.updated'
    correlation_id VARCHAR(100) NOT NULL,
    provider_event_id UUID REFERENCES provider_events(id) ON DELETE SET NULL,
    payload JSONB NOT NULL,
    schema_version VARCHAR(20) NOT NULL DEFAULT '2.0',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. webhook_subscriptions (Consumer Webhooks)
CREATE TABLE webhook_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    target_url TEXT NOT NULL,
    signing_secret TEXT NOT NULL,
    subscribed_events TEXT[] NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. webhook_deliveries (Transactional Outbox)
CREATE TABLE webhook_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subscription_id UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
    canonical_event_id UUID NOT NULL REFERENCES canonical_events(id) ON DELETE CASCADE,
    status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending' | 'delivered' | 'failed' | 'retrying'
    attempt_count INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    next_retry_at TIMESTAMPTZ,
    last_status_code INT,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. outbound_commands
CREATE TABLE outbound_commands (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    idempotency_key VARCHAR(255) NOT NULL,
    command_type VARCHAR(50) NOT NULL, -- 'send_message' | 'send_template'
    payload JSONB NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'queued', -- 'queued' | 'processing' | 'succeeded' | 'failed' | 'unknown_reconciliation_required'
    provider_response JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_tenant_idempotency_key UNIQUE (tenant_id, idempotency_key)
);

-- 14. sync_cursors (Phục vụ Hybrid Polling)
CREATE TABLE sync_cursors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    sync_type VARCHAR(50) NOT NULL, -- 'leads' | 'messages'
    cursor_value TEXT NOT NULL,
    last_polled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_connection_sync_type UNIQUE (connection_id, sync_type)
);

-- 15. audit_logs
CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_type VARCHAR(50) NOT NULL, -- 'system' | 'api_key' | 'user'
    actor_id VARCHAR(255) NOT NULL,
    action VARCHAR(100) NOT NULL,
    resource_type VARCHAR(100) NOT NULL,
    resource_id VARCHAR(255),
    changes JSONB,
    correlation_id VARCHAR(100),
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 16. dead_letter_jobs (DLQ)
CREATE TABLE dead_letter_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    queue_name VARCHAR(100) NOT NULL,
    payload JSONB NOT NULL,
    error_reason TEXT NOT NULL,
    stack_trace TEXT,
    retry_count INT NOT NULL,
    correlation_id VARCHAR(100),
    status VARCHAR(50) NOT NULL DEFAULT 'open', -- 'open' | 'replayed' | 'discarded'
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Thiết lập Indexes cho truy vấn hiệu năng cao
CREATE INDEX idx_connections_tenant ON connections(tenant_id, status);
CREATE INDEX idx_channel_identities_lookup ON channel_identities(tenant_id, connection_id, provider_user_id);
CREATE INDEX idx_messages_conversation ON messages(tenant_id, conversation_id, sent_at DESC);
CREATE INDEX idx_provider_events_status ON provider_events(tenant_id, status, created_at DESC);
CREATE INDEX idx_canonical_events_lookup ON canonical_events(tenant_id, correlation_id, event_type);
CREATE INDEX idx_webhook_deliveries_pending ON webhook_deliveries(status, next_retry_at) WHERE status IN ('pending', 'retrying');
CREATE INDEX idx_dlq_status ON dead_letter_jobs(tenant_id, status, created_at DESC);
CREATE INDEX idx_audit_logs_correlation ON audit_logs(tenant_id, correlation_id);

```

### 7.3 Anti-False-Merge Contact Resolution Rules

* Cấm tuyệt đối việc tự động gộp (Auto-Merge) các thực thể `contacts` chỉ dựa vào thuộc tính `display_name` (tên hiển thị) hoặc thông tin không xác thực.

* Một `channel_identity` mới tiếp nhận sẽ được tạo riêng rẽ và gán với `contact_id = NULL` hoặc tạo mới một contact độc lập.

* Quá trình gộp danh tính người dùng chỉ được thực thi khi thỏa mãn một trong các điều kiện xác minh cao cấp:

  1. Số điện thoại (`primary_phone`) trùng khớp và được cung cấp qua token ủy quyền chính thống (ví dụ: Zalo User Access Token với sự đồng ý của người dùng, hoặc Lead Form đã xác minh SMS OTP).

  2. Địa chỉ email (`primary_email`) trùng khớp từ nguồn đã qua xác thực (Verified Lead).

  3. Chỉ định gộp thủ công từ phía người quản trị thông qua màn hình Console hoặc lệnh Explicit Link API từ Consumer.

### 7.4 Multi-Tenant Isolation & Row-Level Security (PostgreSQL RLS)

Hệ thống kích hoạt Row-Level Security trên toàn bộ bảng cơ sở dữ liệu. Mọi tương tác dữ liệu từ tầng ứng dụng trước khi thực thi truy vấn đều phải thiết lập biến phiên làm việc `app.current_tenant_id` trong cùng explicit transaction:

```
-- Ví dụ thiết lập RLS trên bảng contacts
ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contacts FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_contacts ON contacts
    FOR ALL
    USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Ví dụ áp dụng tương tự trên bảng messages
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_messages ON messages
    FOR ALL
    USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

```

### 7.5 Chính sách Data Retention & Schema Versioning

* Bản ghi thô `provider_events` được duy trì trong 30 ngày (đối với PoC) và tối đa 90 ngày (đối với môi trường Production), sau đó tự động xóa hoặc di chuyển vào vùng lưu trữ lạnh thông qua cronjob chạy ngoài giờ cao điểm.

* Dữ liệu Canonical Entities được bảo lưu toàn vẹn vô thời hạn cho tới khi nhận lệnh xóa định danh (GDPR/PDPA Purge) từ Tenant.

* Mọi cấu trúc bản ghi lưu trữ tại `provider_events` và `canonical_events` bắt buộc kèm theo trường `schema_version` (chuẩn cố định hiện tại: `"2.0"`).

## 8. API Contract

* **Base URL:** `https://api.connector.domain.internal/v1`

* **Phương thức xác thực:** `Authorization: Bearer <tenant_api_key>`

* **Phân trang danh sách:** Cursor Pagination (`?cursor=<record_id>&limit=50`)

### 8.1 Quản lý Kết nối (Connections API)

#### `POST /v1/connections`

Tạo mới cấu hình kết nối cho một Provider.

```
// Request Body
{
  "provider": "zalo",
  "account_identifier": "oa_91283019283",
  "metadata": {
    "oa_name": "Doanh Nghiệp Mẫu Test"
  },
  "credentials": {
    "access_token": "mock_zalo_access_token_v4",
    "refresh_token": "mock_zalo_refresh_token_v4",
    "webhook_secret": "zalo_oa_secret_mac_key"
  }
}

// Response: 201 Created
{
  "id": "c4b312b1-5e82-4c28-b0a3-f11d17a3a921",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "provider": "zalo",
  "account_identifier": "oa_91283019283",
  "status": "active",
  "created_at": "2026-12-15T08:00:00Z"
}

```

#### `GET /v1/connections`

Liệt kê các kết nối thuộc Tenant kèm trạng thái vận hành.

```
// Response: 200 OK
{
  "data": [
    {
      "id": "c4b312b1-5e82-4c28-b0a3-f11d17a3a921",
      "provider": "zalo",
      "account_identifier": "oa_91283019283",
      "status": "active",
      "created_at": "2026-12-15T08:00:00Z"
    }
  ],
  "next_cursor": null
}

```

#### `POST /v1/connections/{id}/reconnect`

Cập nhật lại credentials khi kết nối bị hết hạn token hoặc chuyển sang trạng thái `reauthorization_required`.

```
// Request Body
{
  "credentials": {
    "access_token": "new_refreshed_access_token",
    "refresh_token": "new_single_use_refresh_token"
  }
}

// Response: 200 OK
{
  "id": "c4b312b1-5e82-4c28-b0a3-f11d17a3a921",
  "status": "active",
  "updated_at": "2026-12-15T08:30:00Z"
}

```

#### `GET /v1/providers/capabilities`

Truy vấn ma trận tính năng được kích hoạt theo môi trường thực tế của hệ thống.

```
// Response: 200 OK
{
  "providers": {
    "zalo": {
      "messaging": "supported",
      "leads": "unsupported",
      "implementation_mode": "REAL_PROVIDER"
    },
    "facebook": {
      "messaging": "requires_review",
      "leads": "requires_review",
      "implementation_mode": "SIMULATED"
    },
    "tiktok": {
      "messaging": "unsupported",
      "leads": "supported",
      "implementation_mode": "SIMULATED"
    }
  }
}

```

### 8.2 Truy vấn dữ liệu Canonical (Canonical Data API)

#### `GET /v1/contacts?cursor={id}&limit=50`

```
// Response: 200 OK
{
  "data": [
    {
      "id": "771e8400-e29b-41d4-a716-446655440000",
      "primary_phone": "+84901234567",
      "primary_email": "nguyen.van.a@example.com",
      "display_name": "Nguyễn Văn A",
      "identities": [
        {
          "provider": "zalo",
          "provider_user_id": "zalo_uid_8823192",
          "connection_id": "c4b312b1-5e82-4c28-b0a3-f11d17a3a921"
        }
      ]
    }
  ],
  "next_cursor": "771e8400-e29b-41d4-a716-446655440000"
}

```

#### `GET /v1/conversations/{id}/messages?cursor={id}&limit=50`

```
// Response: 200 OK
{
  "data": [
    {
      "id": "992e8400-e29b-41d4-a716-446655440111",
      "conversation_id": "881e8400-e29b-41d4-a716-446655440222",
      "direction": "inbound",
      "sender_type": "contact",
      "content_text": "Xin chào, tôi cần tư vấn gói dịch vụ doanh nghiệp.",
      "sent_at": "2026-12-15T08:15:30Z",
      "attachments": []
    }
  ],
  "next_cursor": null
}

```

### 8.3 Lệnh gửi tin Outbound (Outbound Commands API)

#### `POST /v1/messages`

Gửi tin nhắn phản hồi tới người dùng. Bắt buộc cung cấp Header `Idempotency-Key`. Hệ thống trả về `202 Accepted` và xử lý bất đồng bộ.

```
// Request Headers:
// Authorization: Bearer <tenant_api_key>
// Idempotency-Key: cmd_client_unique_key_001

// Request Body
{
  "connection_id": "c4b312b1-5e82-4c28-b0a3-f11d17a3a921",
  "recipient_id": "zalo_uid_8823192",
  "message_type": "text",
  "content": {
    "text": "Chào bạn, chuyên viên phụ trách sẽ hỗ trợ bạn ngay lập tức!"
  }
}

// Response: 202 Accepted
{
  "command_id": "112e8400-e29b-41d4-a716-446655449999",
  "idempotency_key": "cmd_client_unique_key_001",
  "status": "queued",
  "created_at": "2026-12-15T08:16:00Z"
}

```

#### `GET /v1/outbound-commands/{id}`

Tra cứu trạng thái của lệnh gửi tin nhắn.

```
// Response: 200 OK
{
  "id": "112e8400-e29b-41d4-a716-446655449999",
  "status": "succeeded",
  "provider_response": {
    "provider_message_id": "msg_zalo_external_12345",
    "error": 0,
    "message": "Success"
  },
  "updated_at": "2026-12-15T08:16:02Z"
}

```

### 8.4 Quản lý Đăng ký Webhook cho Consumer (Webhook Subscriptions)

#### `POST /v1/webhook-subscriptions`

```
// Request Body
{
  "target_url": "https://crm.example.com/api/connector-webhook",
  "subscribed_events": ["message.received", "lead.created"]
}

// Response: 201 Created
{
  "id": "sub_550e8400-e29b-41d4-a716-446655440000",
  "target_url": "https://crm.example.com/api/connector-webhook",
  "signing_secret": "whsec_8f934a781b2e4d0c9f1a238475bcda67",
  "subscribed_events": ["message.received", "lead.created"],
  "is_active": true
}

```

### 8.5 Hợp đồng Outbound Webhook gửi tới Consumer (Demo CRM)

Khi có sự kiện chuẩn hóa, Connector Platform gửi HTTP POST tới `target_url` của Consumer kèm các Headers bảo mật:

* `X-Connector-Event-Id`: UUID của `canonical_events`.

* `X-Connector-Delivery-Id`: UUID của `webhook_deliveries`.

* `X-Connector-Timestamp`: Unix Timestamp thời điểm phát.

* `X-Connector-Signature`: `v1=<hex(HMAC-SHA256(timestamp + "." + raw_body, signing_secret))>`.

```
// Payload mẫu: message.received
{
  "event_id": "7a3b4c12-3456-7890-abcd-ef1234567890",
  "event_type": "message.received",
  "schema_version": "2.0",
  "timestamp": "2026-12-15T08:15:30Z",
  "correlation_id": "corr_91283019283_msg_01",
  "data": {
    "connection_id": "c4b312b1-5e82-4c28-b0a3-f11d17a3a921",
    "provider": "zalo",
    "channel_identity": {
      "provider_user_id": "zalo_uid_8823192",
      "display_name": "Nguyễn Văn A"
    },
    "conversation_id": "881e8400-e29b-41d4-a716-446655440222",
    "message": {
      "provider_message_id": "zalo_msg_102938475",
      "direction": "inbound",
      "sender_type": "contact",
      "text": "Xin chào, tôi cần tư vấn gói dịch vụ doanh nghiệp.",
      "attachments": []
    }
  }
}

```

```
// Payload mẫu: lead.created
{
  "event_id": "8b4c5d23-4567-8901-bcde-fa2345678901",
  "event_type": "lead.created",
  "schema_version": "2.0",
  "timestamp": "2026-12-15T08:20:00Z",
  "correlation_id": "corr_tiktok_lead_554433",
  "data": {
    "connection_id": "d5c423c2-6f93-5d39-c1b4-a22e28b4b032",
    "provider": "tiktok",
    "lead_id": "tiktok_lead_998877",
    "form_id": "form_tet_khuyen_mai_2026",
    "submitted_at": "2026-12-15T08:19:50Z",
    "lead_data": {
      "full_name": "Trần Thị B",
      "phone_number": "+84988776655",
      "email": "tranthib@example.com",
      "interested_product": "Cloud Backup Solution"
    }
  }
}

```

### 8.6 Định dạng lỗi chuẩn hóa (Standard Error Envelope)

Mọi phản hồi lỗi đều tuân thủ cấu trúc đồng nhất:

```
{
  "error": {
    "code": "INVALID_SIGNATURE",
    "message": "The webhook cryptographic signature did not match the computed digest.",
    "correlation_id": "req_881273918237",
    "details": []
  }
}

```

## 9. Webhook & Event Processing

### 9.1 Quy tắc tiếp nhận Inbound (Ingestion Rules)

* Fastify Webhook Gateway bắt buộc phân tích HTTP Body dưới dạng Buffer thô (Raw Bytes) bằng cấu hình Content Parser tùy biến, lưu trữ `req.rawBody` trước khi chuyển thể JSON. Chữ ký số từ Headers (`X-Hub-Signature-256`, `mac`, `signature`) được thẩm định toán học với `webhook_secret` tương ứng của kết nối.

* Toàn bộ payload nguyên thủy, headers và thông tin bảo mật bắt buộc phải được ghi nhận (Persist) vào bảng `provider_events` và tạo message trong queue `pgmq` trước khi Gateway trả về HTTP `200 OK`. Nếu có lỗi kết nối Supabase, Gateway trả về HTTP `503 Service Unavailable` để bên ngoài kích hoạt cơ chế gửi lại.

* **Đặc tả xác thực Webhook theo từng Provider `[CONFIRMED]`:**

  * **Zalo Webhook Ingress:** Cổng kết nối phải là cổng chuẩn 443 (không dùng custom port). Phản hồi `200 OK` trong vòng `<= 2 giây` để tránh kích hoạt Zalo Retry Storm (`30s, 5m, 15m, 30m, 1h`). Trích xuất `num_retry` để đối chiếu với bảng `provider_events`.

  * **Facebook GET Challenge & Post Ingress:** Endpoint Fastify tiếp nhận cả method `GET` và `POST`. Tuyến `GET` xử lý thẩm định `hub.verify_token` và trả về nội dung text thuần `hub.challenge`. Tuyến `POST` xác thực chữ ký `sha256` từ header `X-Hub-Signature-256`. Với sự kiện `leadgen`, worker lập tức kích hoạt job tải chi tiết Lead payload từ Graph API trước khi quá hạn 90 ngày của Meta.

  * **Semi-Manual Ingestion Pipeline (`MANUAL_CAPTURE`):** Payload phát sinh từ biểu mẫu nhập nhanh hoặc trích xuất ảnh chụp tin nhắn cá nhân được ghi vào bảng `provider_events` với `provider = 'manual'`, `signature_status = 'skipped'`, bổ sung metadata `source_type = MANUAL_CAPTURE`, `captured_by = <user_id>`, `captured_at` và thời điểm xác nhận của nhân viên.

### 9.2 Cam kết xử lý & Thứ tự (Processing Guarantees & Ordering)

* Hệ thống vận hành trên nguyên lý **At-Least-Once Delivery**. Một sự kiện có thể được tiêu thụ nhiều lần trong trường hợp Worker bị ngắt đột ngột trước khi hoàn thành lệnh xác nhận (Ack).

* Cơ chế loại trùng (Deduplication) 2 lớp:

  * **Lớp 1 (Ingestion Deduplication):** Dựa trên chuỗi băm `idempotency_fingerprint = SHA256(provider + raw_body)` hoặc `(tenant_id, provider, provider_event_id)` với ràng buộc `UNIQUE` trên bảng `provider_events`.

  * **Lớp 2 (Canonical Upsert Idempotency):** Dựa trên các ràng buộc cơ sở dữ liệu `uq_conversation_provider_msg`, `uq_connection_provider_lead` và bảng Outbox. Nếu sự kiện đã tồn tại, Worker cập nhật trạng thái đã xử lý và xác nhận đóng message trong hàng đợi.

* **Thứ tự xử lý bản tin (Ordering):** Được bảo đảm ở mức Best-Effort cục bộ theo khóa phân vùng `(connection_id, provider_conversation_id)` dựa trên tem thời gian `sent_at` của nhà cung cấp. Hệ thống không cam kết Global Total Ordering trên toàn hệ thống đa kết nối.

### 9.3 Xử lý thử lại, Exponential Backoff, DLQ & Replay

* Cơ chế tính toán thời gian lùi (Exponential Backoff kèm Jitter ngẫu nhiên):
  `delay_seconds = min(max_delay, base_delay * 2^attempt) + random_jitter(0, 1000ms)`
  Chu kỳ giãn cách chuẩn: Lần 1: 5s, Lần 2: 15s, Lần 3: 45s, Lần 4: 2 phút, Lần 5: 10 phút. Tối đa 5 lần thử lại (`max_attempts = 5`).

* Phân loại lỗi:

  * **Transient Errors (Lỗi tạm thời):** HTTP `408`, `429` (tôn trọng giá trị header `Retry-After`), các mã `5xx` từ Consumer/Provider, hoặc Network Socket Timeout -> Cho phép tiếp tục Thử lại (Retry).

  * **Permanent Errors (Lỗi vĩnh viễn):** HTTP `400`, `401`, `403`, Chữ ký số không hợp lệ, Schema mismatch không thể parse -> Lập tức chuyển bản ghi vào bảng `dead_letter_jobs` (DLQ) hoặc chuyển kết nối sang trạng thái `reauthorization_required`.

* **Cơ chế Replay:** Từ bảng điều khiển Console hoặc API `POST /v1/dlq/{id}/replay`, khi một job được kích hoạt xử lý lại, hệ thống sinh một `correlation_id` mới gắn kèm thuộc tính `parent_correlation_id` chỉ đến bản ghi cũ và ghi nhận hành động vào `audit_logs`.

### 9.4 Xử lý Timeout không rõ ràng ở Outbound Command (Ambiguous Timeout)

Khi Connector Platform thực hiện lệnh gửi tin phản hồi tới External Provider (ví dụ: POST tới Zalo Open API) mà kết nối HTTP bị timeout (vượt ngưỡng 15 giây) hoặc trả về mã lỗi mạng không rõ nguyên nhân:

* Hệ thống tuyệt đối **KHÔNG** tự động gửi lại lệnh đó ngay lập tức (tránh hiện tượng gửi tin nhắn nhân bản tới thiết bị khách hàng).

* Trạng thái của bản ghi `outbound_commands` lập tức chuyển thành `unknown_reconciliation_required`.

* Lệnh sẽ được giải quyết thông qua việc kiểm tra đối soát với webhook trạng thái chuyển phát trả về sau đó của Provider, hoặc thông qua nút thao tác kiểm tra tình trạng trên Connector Console.

## 10. Security & Reliability

### 10.1 Thực thi cô lập Multi-Tenant & RLS Hardening `[CONFIRMED]`

* Mọi HTTP Request gửi tới API Layer đều phải mang theo API Key của Tenant. Middleware giải mã API Key thành `tenant_id` và thiết lập biến ngữ cảnh cho phiên truy vấn cơ sở dữ liệu trong explicit transaction:

  ```
  SET LOCAL app.current_tenant_id = 'tenant-uuid-here';
  
  ```

* Cơ sở dữ liệu Supabase PostgreSQL thực thi Row-Level Security tự động lọc toàn bộ các truy vấn `SELECT`, `UPDATE`, `DELETE`, ngăn chặn tuyệt đối hiện tượng rò rỉ dữ liệu chéo giữa các bên thuê (Tenants).

* **Gia cố RLS Hardening (Defense-in-Depth):** Bắt buộc thiết lập `ALTER TABLE <table_name> FORCE ROW LEVEL SECURITY;` trên toàn bộ 16 bảng. Quyền kết nối ứng dụng (Database Application Role) tuyệt đối KHÔNG có quyền `BYPASSRLS` hoặc `SUPERUSER`.

### 10.2 Mô hình Phân quyền 2 Lớp (2-Layer RBAC) & Cổng Quản trị SysAdmin (`/admin`) `[CONFIRMED]`

* **Lớp 1 — Cờ Quyền Hạt Mịn (Granular Permission Flags):** Mỗi tính năng kỹ thuật và nghiệp vụ được kiểm soát bởi một permission flag độc lập (ví dụ: `can_view_raw_payloads`, `can_replay_dlq`, `can_rotate_tokens`, `can_manual_capture`). Giúp người quản trị kích hoạt hoặc thu hồi từng năng lực riêng lẻ mà không làm rối cấu trúc giao diện.

* **Lớp 2 — Bộ Mẫu Vai Trò Nghiệp Vụ (Role Templates):** Nhóm các quyền thành 6 vai trò nghiệp vụ tiêu chuẩn hiển thị trên hệ thống gồm: `Owner`, `Sales Manager`, `Sales Rep`, `Supervisor`, `Finance`, và `Shareholder`. Việc phân nhóm này bảo đảm quản trị phân quyền luôn mạch lạc và dễ dàng kế thừa.

* **Vai trò `SysAdmin`, Quy tắc Ẩn & Cô lập Cổng `/admin` (Tham chiếu dự án Sương Mai):**

  * **Ẩn hoàn toàn khỏi mọi trang nghiệp vụ:** Tài khoản và vai trò `SysAdmin` **không bao giờ được hiển thị** trên bất kỳ trang nghiệp vụ, bảng danh sách người dùng, dropdown chọn vai trò hay giao diện bán hàng nào dành cho `Owner`/nhân viên.

  * **Chỉ `SysAdmin` mới dùng cổng `/admin`:** Toàn bộ tuyến đường `/admin` là không gian kỹ thuật độc lập chỉ cho phép vai trò `SysAdmin` truy cập (chặn các vai trò nghiệp vụ kể cả `Owner` ở tầng routing/middleware nếu không có session `SysAdmin`).

  * **Phạm vi công việc:** Tập trung vào thiết lập hạ tầng tầng thấp, quản trị mã khóa, feature flags, chẩn đoán sức khỏe hệ thống và cấu hình kết nối; `SysAdmin` tuyệt đối không tham gia xử lý các tác vụ kinh doanh, kế toán hay bán hàng hằng ngày.

### 10.3 Quản lý thông tin xác thực (Credential Management)

* Toàn bộ `access_token`, `refresh_token`, và `webhook_secret` được mã hóa mức Envelope Encryption bằng thuật toán đối xứng **AES-256-GCM** trước khi lưu trữ vào bảng `connection_credentials`. Khóa mã hóa chính (`MASTER_ENCRYPTION_KEY`) được lưu trữ tại biến môi trường, không lưu trong cơ sở dữ liệu.

* Hệ thống cấm tuyệt đối việc in các chuỗi token hoặc secret ra log hệ thống; mọi dữ liệu nhạy cảm hiển thị trên Console đều phải được che giấu (masking, chỉ hiển thị 4 ký tự cuối).

* **Thực thi Atomic Refresh Token Rotation:** Đối với các Provider áp dụng chính sách Refresh Token dùng một lần như Zalo OAuth v4, quá trình cấp mới token phải được bọc trong PostgreSQL Transaction kết hợp Advisory Lock theo khóa `connection_id`:

  ```
  SELECT pg_advisory_xact_lock(hashtext('conn_token_' || connection_id::text));
  
  ```

  Ràng buộc này ngăn ngừa hiện tượng race condition khi nhiều luồng cùng cố gắng xoay vòng một refresh token.

### 10.4 Độ tin cậy & Mục tiêu vận hành PoC (Internal SLO Targets)

* Tỷ lệ xác thực thành công Inbound Webhook: 100% các request hợp lệ phải được xác thực đúng.

* Thời gian phản hồi Webhook Ingress (p95): `< 500ms` (tiếp nhận, kiểm tra chữ ký, lưu DB và xếp hàng đợi).

* Thời gian trễ xử lý hàng đợi (Worker Queue Lag p95): `< 60 giây` ở mức tải PoC (10 sự kiện/phút).

* Tổng mức tiêu thụ bộ nhớ RAM thực tế trên VM: Toàn bộ quá trình chạy không vượt quá `750 MB / 1024 MB`.

## 11. Connector Console

Connector Console là giao diện quản trị kỹ thuật, công cụ giám sát vận hành (Developer/Ops Portal) dành riêng cho kỹ sư tích hợp, **KHÔNG PHẢI VÀ KHÔNG CHỨA BẤT KỲ TÍNH NĂNG NGHIỆP VỤ NÀO CỦA CRM**.

**Tích hợp Phân quyền `SysAdmin` & Cô lập Cổng `/admin` `[CONFIRMED]`:** Cổng `/admin` **chỉ dành riêng cho `SysAdmin`** truy cập; `SysAdmin` **ẩn hoàn toàn khỏi mọi trang nghiệp vụ**. Các màn hình quản trị hạ tầng, cấu hình mã hóa token, cấp phát API Key và xử lý DLQ được bảo vệ nghiêm ngặt bằng session `SysAdmin` kết hợp Granular Permission Flags.

Hệ thống cung cấp 9 màn hình chức năng cốt lõi:

| STT | Màn hình | Mục tiêu kỹ thuật | Dữ liệu & Thành phần hiển thị | Thao tác người dùng | API tích hợp | 
| ----- | ----- | ----- | ----- | ----- | ----- | 
| 1 | **Dashboard** | Giám sát tức thời sức khỏe hệ thống và thông lượng xử lý. | \- Số lượng kết nối (Active, Degraded)  \- Biểu đồ thông lượng Event 24h  \- Độ sâu hàng đợi Queue & DLQ  \- Chỉ số tiêu thụ RAM/CPU VM | \- Chọn khoảng thời gian lọc  \- Xem nhanh cảnh báo lỗi | `GET /v1/healthz`  `GET /v1/metrics`  `GET /v1/connections` | 
| 2 | **Connections** | Quản lý toàn diện kết nối các kênh mạng xã hội. | \- Bảng danh sách kết nối theo Tenant  \- Provider icon, Account Identifier  \- Trạng thái Token & Hạn sử dụng | \- Tạo kết nối OAuth / Simulator  \- Kích hoạt Reconnect / Đổi Token  \- Hủy kết nối (Disconnect) | `GET /v1/connections`  `POST /v1/connections`  `POST /v1/connections/{id}/reconnect` | 
| 3 | **Provider Capabilities** | Minh bạch hóa trạng thái hỗ trợ kỹ thuật theo từng kênh. | \- Ma trận tính năng từng Provider  \- Nhãn: Supported, Requires Review, Simulated  \- Bằng chứng kiểm thử (Verification Dossier) | \- Xem tài liệu kỹ thuật API  \- Xem log phản hồi xác minh | `GET /v1/providers/capabilities` | 
| 4 | **Event Explorer** | Tra cứu và đối soát dữ liệu thô và dữ liệu đã chuẩn hóa. | \- Bộ lọc theo: Correlation ID, Event ID, Provider  \- Màn hình so sánh Side-by-Side: Raw JSON vs Canonical JSON | \- Tìm kiếm theo mã giao dịch  \- Sao chép JSON chuẩn hóa | `GET /v1/events`  `GET /v1/events/{id}` | 
| 5 | **API Playground** | Hỗ trợ lập trình viên kiểm thử nhanh API Outbound và Canonical. | \- Trình soạn Request trực tiếp (cung cấp sẵn mẫu)  \- Hiển thị Headers, Body, Response Status Code | \- Thực thi lệnh gửi tin nhắn thử nghiệm  \- Tra cứu nhanh Contact/Message | `POST /v1/messages`  `GET /v1/contacts` | 
| 6 | **Webhook Tester** | Công cụ phát payload giả lập để kiểm tra luồng Ingress. | \- Form chọn Provider (Zalo, FB, TikTok)  \- Tự động tính chữ ký HMAC hợp lệ hoặc cố tình làm sai | \- Bắn Webhook giả lập vào Gateway  \- Quan sát kết quả Ingestion theo thời gian thực | `POST /v1/simulator/webhook-dispatch` | 
| 7 | **Logs** | Phân tích và truy vết lỗi tập trung theo luồng xử lý. | \- Danh sách Structured JSON Logs  \- Lọc theo Correlation ID, Level (`INFO`, `WARN`, `ERROR`) | \- Xem Stack trace đầy đủ  \- Lọc lỗi xảy ra trong 1h qua | `GET /v1/audit-logs` | 
| 8 | **Queue & DLQ** | Giám sát và phục hồi các tiến trình xử lý thất bại. | \- Danh sách Dead Letter Jobs  \- Thông tin lỗi, Stack trace, Số lần đã retry  \- Trạng thái Job (`open`, `replayed`) | \- Xem chi tiết payload lỗi  \- Bấm Replay xử lý lại Job  \- Discard bỏ qua Job | `GET /v1/dlq`  `POST /v1/dlq/{id}/replay` | 
| 9 | **Developer Settings** | Quản trị khóa truy cập API và đăng ký Webhook Consumer. | \- Danh sách Tenant API Keys (Masked)  \- Cấu hình Webhook Subscriptions (URL, Secret)  \- Danh sách sự kiện đăng ký nhận | \- Tạo mới / Thu hồi API Key  \- Đăng ký URL Webhook cho CRM  \- Xem Secret dùng xác thực chữ ký | `POST /v1/webhook-subscriptions`  `GET /v1/webhook-subscriptions` | 

## 12. Scenario Catalog

Bảng 12 kịch bản kiểm thử định lượng đóng vai trò làm tiêu chuẩn nghiệm thu độc lập cho bản PoC:

| Scenario ID | Provider | Scenario Name | Preconditions | Input | Processing | Expected Output | Acceptance Criteria | Test Evidence | Status | 
| ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | 
| **SCN-01** | Zalo OA | Authorization Flow & Token Encryption | App ID và Secret đã cấu hình trên hệ thống. | OAuth Authorization Code nhận từ Zalo Redirect. | Đổi Code lấy Token v4; mã hóa AES-256-GCM; lưu vào DB. | Tạo bản ghi `connections` và `connection_credentials` thành công. | Access/Refresh Token được mã hóa trong DB; API trả lời `201 Created`. | Raw DB dump (chỉ thấy chuỗi mã hóa) và Audit log kết nối. | `CONFIRMED` | 
| **SCN-02** | Zalo OA | Inbound Message Normalization | Kết nối Zalo OA đang ở trạng thái `active`. | Webhook event `user_send_text` kèm chữ ký MAC hợp lệ. | Xác thực chữ ký; Enqueue; Worker chuẩn hóa và lưu DB; Outbox trigger. | Tin nhắn xuất hiện trong `messages`; Webhook gửi tới CRM thành công. | Chữ ký hợp lệ trả về `200 OK` trong 500ms; CRM nhận đúng chữ ký HMAC. | Ingress log, Canonical DB row, và Access log phía Demo CRM. | `CONFIRMED` | 
| **SCN-03** | TikTok | Inbound Lead Ads Handling | Kết nối TikTok Lead Generation đã thiết lập. | Giả lập Webhook Lead Event hoặc Polling Lead Data. | Trích xuất Lead fields; kiểm tra Idempotency; ghi vào `leads`. | Bản ghi Lead chuẩn hóa được tạo; chuyển phát thành công tới CRM. | Dữ liệu họ tên, SĐT, Email không bị thất lạc; không bị gộp sai Contact. | Payload log và Bản ghi lưu tại bảng `leads` và `canonical_events`. | `PROPOSED` | 
| **SCN-04** | All | Anti-False-Merge Contact Resolution | Đã có Contact tên "Nguyen Van A" từ kênh Zalo. | Webhook từ Facebook tạo message của người dùng tên "Nguyen Van A". | Worker kiểm tra định danh; không tìm thấy số điện thoại đã xác thực. | Tạo mới `channel_identity` và Contact riêng biệt; không gộp bản ghi. | Hai `contact_id` hoàn toàn khác nhau được duy trì trong cơ sở dữ liệu. | Query SQL chứng minh tồn tại 2 contacts độc lập cùng tên hiển thị. | `CONFIRMED` | 
| **SCN-05** | All | Duplicate Event Idempotency | Hệ thống đang hoạt động bình thường. | Webhook Gateway nhận cùng 1 payload event 3 lần liên tiếp. | Lần 1: Lưu DB và Enqueue. Lần 2 & 3: Bị chặn bởi unique fingerprint. | Cả 3 lần đều trả về HTTP `200 OK`; chỉ có duy nhất 1 bản ghi được xử lý. | Bảng `messages` hoặc `leads` chỉ tăng đúng 1 dòng; không duplicate webhook CRM. | Bảng `provider_events` ghi nhận chặn trùng; `Count(*)` bảng đích = 1. | `CONFIRMED` | 
| **SCN-06** | All | Invalid Webhook Signature Rejection | Webhook Gateway đang mở tiếp nhận. | Webhook request có HTTP Body bị sửa đổi (Sai lệch so với Header MAC). | Webhook Gateway tính toán HMAC digest và phát hiện sai lệch. | Lập tức từ chối và trả về HTTP `401`/`403` Unauthorized. | Tuyệt đối không lưu vào `provider_events`; không đẩy message vào queue. | Ingress error log ghi nhận mã lỗi `INVALID_SIGNATURE`. | `CONFIRMED` | 
| **SCN-07** | Platform | Worker Crash & Auto Recovery | Hàng đợi có 10 jobs đang chờ xử lý. | Tiến hành gửi lệnh `kill -9` đột ngột tới tiến trình `connector-worker`. | Systemd tự khởi động lại worker; Worker lấy lại job theo Visibility Timeout. | Toàn bộ 10 jobs được xử lý hoàn tất mà không bị mất mát dữ liệu. | Zero message loss; các job đang chạy dở được xử lý lại an toàn nhờ Idempotency. | Systemd restart log, Hàng đợi `pgmq` sạch bản ghi sau phục hồi. | `CONFIRMED` | 
| **SCN-08** | Platform | Transient Error & Backoff Retry | Demo CRM tạm thời tắt kết nối (Trả về HTTP `503`). | Worker phát Webhook chuyển giao sự kiện chuẩn hóa tới Demo CRM. | Chuyển phát thất bại; Worker kích hoạt Backoff; lên lịch retry. | Bản ghi `webhook_deliveries` tăng `attempt_count` và ghi nhận lịch hẹn. | Lần thử lại tuân thủ giãn cách: 5s, 15s, 45s; không thử lại dồn dập. | Cột `next_retry_at` được cập nhật chính xác theo thuật toán Backoff. | `CONFIRMED` | 
| **SCN-09** | Platform | Dead Letter Queue Routing | Demo CRM trả về mã lỗi HTTP `400 Bad Request` liên tục. | Webhook delivery thất bại liên tục vượt quá số lần tối đa (`attempt=5`). | Worker ngừng retry; đóng gói context và đẩy sang `dead_letter_jobs`. | Trạng thái delivery chuyển sang `failed`; bản ghi mới xuất hiện trong DLQ. | Thông tin lỗi và Stack trace được lưu giữ đầy đủ; phát cảnh báo trên Dashboard. | Truy vấn bản ghi trong bảng `dead_letter_jobs` với trạng thái `open`. | `CONFIRMED` | 
| **SCN-10** | Platform | DLQ Inspection & Safe Replay | Lỗi tại Demo CRM đã được lập trình viên khắc phục xong. | Người vận hành bấm nút "Replay" trên màn hình Queue & DLQ của Console. | Hệ thống lấy payload từ DLQ; cấp `correlation_id` mới; đẩy lại vào Outbox. | Sự kiện được chuyển phát thành công tới CRM; Job DLQ chuyển thành `replayed`. | Sự kiện đến được đích; Audit log ghi nhận hành động replay của người dùng. | Audit log bản ghi, Cập nhật trạng thái `replayed` trong bảng DLQ. | `CONFIRMED` | 
| **SCN-11** | Platform | Ambiguous Timeout Handling | Kết nối mạng từ Connector tới Zalo API bị ngắt giữa chừng. | Lệnh Outbound gửi tin nhắn phản hồi bị timeout sau 15 giây chờ đợi. | Hệ thống bắt lỗi timeout; không retry gửi lại; chuyển sang trạng thái nghi vấn. | Lệnh chuyển thành `unknown_reconciliation_required`; không gửi duplicate tin. | Không gửi tin nhắn lặp lại tới người dùng; hiển thị cờ cảnh báo trên Console. | Bản ghi `outbound_commands` có trạng thái đúng như quy định. | `PROPOSED` | 
| **SCN-12** | All | Revoked Connection Lifecycle | Kết nối Zalo OA bị người dùng thu hồi quyền từ trang quản trị Zalo. | Hệ thống gọi API Provider và nhận mã lỗi Token Invalid/Revoked. | Chuyển trạng thái kết nối sang `reauthorization_required`; ngừng outbound. | Các lệnh gửi outbound bị từ chối kèm thông báo rõ ràng; Console báo động. | Trạng thái kết nối cập nhật ngay lập tức; không lặp lại việc gọi API vô ích. | Dashboard hiển thị trạng thái kết nối Degraded/Reauth. | `CONFIRMED` | 

## 13. Infrastructure & Deployment Guide

### 13.1 Thiết lập môi trường Oracle Cloud VM (1 OCPU, 1 GB RAM, Ubuntu 24.04 LTS)

#### 1. Cấu hình Swap vật lý 2 GB chống hiện tượng OOM Crash

```
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
sudo sysctl vm.swappiness=10
echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf

```

#### 2. Cài đặt Runtime Node.js 22 LTS và Caddy Web Server

```
# Cài đặt Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Cài đặt Caddy
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install caddy -y

```

#### 3. Cấu hình Caddy Reverse Proxy (`/etc/caddy/Caddyfile`)

```
api.connector.domain.internal {
    request_body {
        max_size 1MB
    }
    reverse_proxy 127.0.0.1:3000 {
        transport http {
            response_header_timeout 15s
        }
    }
}

```

#### 4. Thiết lập Systemd Service Units

Tệp cấu hình Service Server (`/etc/systemd/system/connector-server.service`):

```
[Unit]
Description=Connector Platform API and Webhook Server
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/connector-platform
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/usr/bin/node --max-old-space-size=300 dist/apps/api/main.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=15
MemoryMax=350M

[Install]
WantedBy=multi-user.target

```

Tệp cấu hình Service Worker (`/etc/systemd/system/connector-worker.service`):

```
[Unit]
Description=Connector Platform Async Queue Worker
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/connector-platform
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --max-old-space-size=256 dist/apps/worker/main.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=20
MemoryMax=300M

[Install]
WantedBy=multi-user.target

```

#### 5. Cấu hình xoay vòng nhật ký (`/etc/logrotate.d/connector-platform`)

```
/var/log/connector/*.log {
    daily
    missingok
    rotate 3
    size 50M
    compress
    delaycompress
    notifempty
    copytruncate
}

```

### 13.2 Kịch bản kiểm tra tài nguyên trước quyết định nâng cấp VM

```
#!/bin/bash
echo "=== RAM Footprint ==="
free -h
echo "=== Top Memory Processes ==="
ps aux --sort=-%mem | head -n 5
echo "=== Platform Health ==="
curl -s http://127.0.0.1:3000/healthz | jq .

```

Nếu tổng lượng RAM thực tế sử dụng (không tính cache/buffer) duy trì ổn định dưới 750 MB, hệ thống đạt chuẩn vận hành và không cần nâng cấp phần cứng.

## 14. Implementation Backlog

Toàn bộ quá trình thực thi dự án được phân chia thành 9 Phase tuần tự, kiểm soát chặt chẽ bằng tiêu chí Definition of Done (DoD):

### Phase 1: Foundation & Infrastructure Setup

* **Mục tiêu:** Chuẩn bị kho lưu trữ monorepo, hạ tầng máy chủ và hệ thống cơ sở dữ liệu.

* **Sản phẩm bàn giao:** Monorepo cấu trúc PNPM, Migration Database khởi tạo trên Supabase, Máy chủ Oracle VM sẵn sàng Systemd và Caddy.

* **Nhiệm vụ kỹ thuật:** Khởi tạo repo; thiết lập cấu hình TypeScript base; viết script migration SQL khởi tạo 16 bảng và kích hoạt RLS; cấu hình swap 2GB trên VM.

* **Phụ thuộc:** Tài khoản Oracle Cloud, Tài khoản Supabase.

* **Tiêu chí chấp nhận:** Chạy migration `up`/`down` thành công; API `/healthz` trả về `200 OK`; RAM Node process < 50 MB lúc nhàn rỗi.

* **Definition of Done:** Toàn bộ script hạ tầng được lưu trong thư mục `infrastructure/`, CI/CD GitHub Actions deploy thành công build mẫu lên VM.

### Phase 2: Core Connector Engine & Queue

* **Mục tiêu:** Xây dựng Webhook Gateway, hàng đợi xử lý bất đồng bộ và khung xử lý Worker.

* **Sản phẩm bàn giao:** Gói `packages/queue`, Module Webhook Gateway lưu trữ raw payload, Worker loop xử lý đơn luồng.

* **Nhiệm vụ kỹ thuật:** Hiện thực hóa Fastify raw body parser; xây dựng logic ghi bảng `provider_events`; tích hợp `pgmq` enqueue/dequeue; xây dựng cơ chế Graceful Shutdown.

* **Phụ thuộc:** Phase 1.

* **Tiêu chí chấp nhận:** Webhook Gateway phản hồi < 500ms; đẩy message vào queue và worker lấy ra xử lý thành công; gửi tín hiệu `SIGTERM` không làm mất job đang chạy.

* **Definition of Done:** 100% Unit test cho module Queue và Ingestion đạt trạng thái Passed.

### Phase 3: Provider Simulator Implementation

* **Mục tiêu:** Cung cấp công cụ giả lập toàn diện phục vụ kiểm thử độc lập mà không cần tài khoản mạng xã hội thật.

* **Sản phẩm bàn giao:** Gói `packages/simulator` có khả năng sinh payload và chữ ký HMAC chuẩn cho Zalo, Facebook, TikTok.

* **Nhiệm vụ kỹ thuật:** Viết code sinh mock webhook events (tin nhắn, leads); viết module giả lập tính chữ ký số; cung cấp script CLI để phát sự kiện giả lập.

* **Phụ thuộc:** Phase 2.

* **Tiêu chí chấp nhận:** Simulator phát được 100 events giả lập với đầy đủ chữ ký hợp lệ/không hợp lệ; Webhook Gateway tiếp nhận chính xác.

* **Definition of Done:** Simulator có thể kích hoạt độc lập qua giao diện Console hoặc file bash script.

### Phase 4: Zalo OA Integration

* **Mục tiêu:** Hoàn thiện Adapter cho Zalo OA (cả môi trường thật lẫn giả lập).

* **Sản phẩm bàn giao:** `connectors/zalo-oa`, xử lý inbound message/follow và outbound reply.

* **Nhiệm vụ kỹ thuật:** Xây dựng thuật toán xác thực chữ ký số Zalo MAC; hiện thực hóa hàm `normalizeEvent` cho tin nhắn và follow; xử lý gọi API gửi tin phản hồi CS; cơ chế xoay vòng Refresh Token với Advisory Lock.

* **Phụ thuộc:** Phase 2, Phase 3.

* **Tiêu chí chấp nhận:** Vượt qua các kịch bản kiểm thử `SCN-01`, `SCN-02`, `SCN-05`, `SCN-06` trên dữ liệu Zalo.

* **Definition of Done:** Báo cáo kiểm thử Zalo hoàn tất với log giao dịch phân tích chi tiết.

### Phase 5: Facebook Integration

* **Mục tiêu:** Xây dựng Adapter tích hợp cho Facebook Fanpage (Messenger & Lead Ads).

* **Sản phẩm bàn giao:** `connectors/facebook`.

* **Nhiệm vụ kỹ thuật:** Xác thực chữ ký `X-Hub-Signature-256`; chuẩn hóa cấu trúc tin nhắn Messenger; chuẩn hóa sự kiện Lead Ads; cấu hình Capability Guard ở trạng thái `SIMULATED` hoặc `PENDING_PERMISSION`.

* **Phụ thuộc:** Phase 2, Phase 3.

* **Tiêu chí chấp nhận:** Tiếp nhận payload Messenger/Lead từ Simulator, chuẩn hóa chính xác vào bảng Canonical Data mà không gây crash hệ thống.

* **Definition of Done:** Module được đóng gói hoàn chỉnh, sẵn sàng kích hoạt tài khoản thật khi có App Review.

### Phase 6: TikTok Integration

* **Mục tiêu:** Xây dựng Adapter cho TikTok Lead Generation.

* **Sản phẩm bàn giao:** `connectors/tiktok`.

* **Nhiệm vụ kỹ thuật:** Hiện thực hóa parser Lead payload; xây dựng cơ chế Polling cursor thông qua bảng `sync_cursors` song song với cơ chế tiếp nhận Webhook; chuẩn hóa dữ liệu biểu mẫu lead.

* **Phụ thuộc:** Phase 2, Phase 3.

* **Tiêu chí chấp nhận:** Kịch bản `SCN-03` đạt kết quả kỳ vọng; dữ liệu khách hàng tiềm năng được ánh xạ chính xác vào Canonical Leads.

* **Definition of Done:** Hoàn tất tài liệu hướng dẫn cấu hình App trên TikTok for Business Developer Portal.

### Phase 7: Connector Console & Demo CRM

* **Mục tiêu:** Xây dựng bảng điều khiển quản trị kỹ thuật và ứng dụng CRM mẫu tiếp nhận sự kiện.

* **Sản phẩm bàn giao:** Ứng dụng Next.js Connector Console (9 màn hình) và ứng dụng Demo CRM độc lập.

* **Nhiệm vụ kỹ thuật:** Lập trình 9 màn hình quản trị trên Console; viết mã nguồn Demo CRM tiếp nhận Webhook có kiểm tra chữ ký số HMAC; hiển thị danh sách Messages và Leads trên Demo CRM.

* **Phụ thuộc:** Toàn bộ các Phase từ 1 đến 6.

* **Tiêu chí chấp nhận:** Thao tác đầy đủ các tính năng: Reconnect, Bắn thử Webhook, Replay DLQ, Gửi tin phản hồi từ Console/CRM.

* **Definition of Done:** Triển khai Connector Console và Demo CRM thành công trên nền tảng Vercel.

### Phase 8: Reliability, Security & Hardening

* **Mục tiêu:** Gia cố tính ổn định, kiểm soát trần bộ nhớ và tăng cường bảo mật toàn diện.

* **Sản phẩm bàn giao:** Bộ kiểm thử tự động về RLS, kịch bản tải bộ nhớ, cấu hình Rate Limiting và Error Handling hoàn chỉnh.

* **Nhiệm vụ kỹ thuật:** Viết Negative Tests kiểm tra Row-Level Security; tiến hành mô phỏng ngắt tiến trình đột ngột (`SCN-07`); kiểm tra rò rỉ bộ nhớ (Memory Leak) sau 10,000 requests giả lập.

* **Phụ thuộc:** Phase 7.

* **Tiêu chí chấp nhận:** Bộ nhớ RAM trên VM luôn < 750 MB; không rò rỉ dữ liệu giữa các Tenants; tỷ lệ phục hồi sau crash đạt 100%.

* **Definition of Done:** Báo cáo kiểm thử tải và bảo mật được phê duyệt.

### Phase 9: End-to-End Demo Acceptance

* **Mục tiêu:** Thực thi toàn diện 12 kịch bản kiểm thử và nghiệm thu phiên bản PoC V2.0.

* **Sản phẩm bàn giao:** Báo cáo nghiệm thu hoàn chỉnh kèm Video ghi lại quá trình thực hiện kịch bản mẫu.

* **Nhiệm vụ kỹ thuật:** Chạy tuần tự từ `SCN-01` đến `SCN-12`; ghi nhận toàn bộ log, truy vấn đối soát dữ liệu cơ sở dữ liệu và chỉ số RAM trên máy chủ.

* **Phụ thuộc:** Toàn bộ hệ thống hoàn chỉnh.

* **Tiêu chí chấp nhận:** 100% các tiêu chí nghiệm thu PoC được đáp ứng đầy đủ.

* **Definition of Done:** Bàn giao tài liệu đặc tả V2.0 và mã nguồn hoàn chỉnh cho nhóm vận hành.

## 15. Acceptance Criteria

Hệ thống được coi là hoàn thành nghiệm thu PoC V2.0 khi và chỉ khi đáp ứng trọn vẹn các điều kiện tiên quyết sau:

* **Architecture Independence:** Connector Platform hoạt động như một dịch vụ độc lập; Demo CRM có thể tắt hoàn toàn mà không làm gián đoạn việc tiếp nhận và xếp hàng sự kiện từ các Provider bên ngoài.

* **Multi-Tenant Security:** RLS được kích hoạt trên 100% bảng nghiệp vụ; kiểm thử truy vấn chéo giữa 2 Tenants khác nhau luôn trả về kết quả rỗng.

* **Ingestion Integrity:** Webhook Ingestion từ chối toàn bộ các request sai chữ ký; tiếp nhận và lưu trữ thành công các request hợp lệ với thời gian trễ p95 < 500ms.

* **Resource Ceiling Compliance:** Tổng bộ nhớ RAM tiêu thụ của cả 2 tiến trình Node.js trên máy chủ vật lý Oracle VM không vượt quá 600 MB (Trần toàn hệ thống kể cả Caddy và OS < 750 MB) dưới điều kiện tải bình thường và tải thử nghiệm.

* **Console Observability:** 9 màn hình quản trị hoạt động thông suốt, hỗ trợ tra cứu Raw Event vs Canonical Event và thực hiện Replay DLQ thành công.

* **Provider Demonstration:** Chứng minh thành công luồng trao đổi dữ liệu với Zalo OA (môi trường kiểm thử thật hoặc giả lập chuẩn xác), Facebook và TikTok (thông qua môi trường Simulator kiểm soát chặt chẽ).

## 16. Architecture Decision Records (ADRs)

### ADR-001: Lựa chọn Modular Monolith thay vì Microservices

* **Bối cảnh:** Hệ thống cần triển khai thử nghiệm trên máy chủ Oracle Cloud Always Free bị giới hạn tài nguyên nghiêm ngặt (1 OCPU, 1 GB RAM).

* **Quyết định:** Xây dựng toàn bộ hệ thống dưới dạng Modular Monolith trong một Monorepo duy nhất, phân chia ranh giới bằng TypeScript Packages nội bộ, vận hành bằng 2 tiến trình Node.js trên máy chủ.

* **Hệ quả:** Tiết kiệm tối đa bộ nhớ RAM, loại bỏ độ trễ mạng giữa các dịch vụ nội bộ (Network Overhead), đơn giản hóa quy trình CI/CD và gỡ lỗi mà vẫn đảm bảo tính độc lập logic để tách thành Microservices trong tương lai nếu cần.

### ADR-002: Sử dụng Supabase PostgreSQL & Queue thay vì tự Host

* **Bối cảnh:** Việc cài đặt PostgreSQL, Redis hoặc Kafka trực tiếp trên máy chủ 1 GB RAM chắc chắn sẽ làm cạn kiệt bộ nhớ và kích hoạt Linux OOM Killer.

* **Quyết định:** Ủy quyền toàn bộ cơ sở dữ liệu lưu trữ Canonical Data, bảo mật RLS và hàng đợi thông điệp (`pgmq` hoặc Transactional Tables) cho dịch vụ Supabase Managed Service.

* **Hệ quả:** Giải phóng hoàn toàn RAM máy chủ cho ứng dụng xử lý, tận dụng được tính năng sao lưu tự động và giao diện quản lý dữ liệu của Supabase.

### ADR-003: Áp dụng Mô hình At-Least-Once Delivery kết hợp Idempotency 2 Lớp

* **Bối cảnh:** Môi trường phân tán qua mạng Internet và Webhook từ các nền tảng mạng xã hội không thể đảm bảo việc chuyển phát Exactly-Once Delivery mà không gây thắt cổ chai hiệu năng.

* **Quyết định:** Chấp nhận chuyển phát bản tin với cơ chế At-Least-Once; toàn bộ trách nhiệm chống trùng lặp dữ liệu được bảo vệ qua 2 lớp: Dấu vân tay băm SHA-256 ở Ingestion và Ràng buộc Unique Constraint kết hợp Transactional Outbox ở tầng Database.

* **Hệ quả:** Đảm bảo an toàn dữ liệu tuyệt đối, ngăn chặn hoàn toàn hiện tượng tạo trùng Contact, Message hoặc Lead kể cả khi Provider gửi lặp Webhook nhiều lần.

### ADR-004: Nghiêm cấm Auto-Merge Contact theo Tên hiển thị

* **Bối cảnh:** Trên các nền tảng mạng xã hội (đặc biệt là Zalo và Facebook), rất nhiều người dùng khác nhau có thể sử dụng chung một tên hiển thị (Display Name), ví dụ: "Nguyễn Văn A".

* **Quyết định:** Không bao giờ thực hiện tự động gộp (Auto-Merge) các danh tính kênh vào một Contact chỉ dựa trên tên gọi. Việc liên kết danh tính chỉ được phép khi có dữ liệu định danh đã xác thực cao cấp (Số điện thoại, Email đã verify) hoặc thao tác chỉ định thủ công từ con người.

* **Hệ quả:** Bảo toàn tính toàn vẹn và trung thực của dữ liệu khách hàng; ngăn ngừa rủi ro lộ lọt thông tin riêng tư giữa những người dùng trùng tên.

### ADR-005: Tách biệt hoàn toàn Connector Console khỏi Demo CRM

* **Bối cảnh:** Trong quá trình phát triển hệ thống tích hợp, đội ngũ phát triển rất dễ sa vào việc bổ sung các tính năng nghiệp vụ CRM vào bảng điều khiển tích hợp.

* **Quyết định:** Connector Console chỉ thuần túy là Developer & Operations Portal (quản lý kết nối, khám phá sự kiện, giám sát hàng đợi, tra cứu DLQ). Toàn bộ nghiệp vụ bán hàng, chăm sóc khách hàng, quản lý pipeline được tách rời sang một ứng dụng Demo CRM độc lập kết nối qua Webhook.

* **Hệ quả:** Duy trì sự trong sáng về ranh giới kiến trúc, giữ cho Connector Platform đúng nghĩa là một Integration Middleware đa năng.

## 17. Antigravity Master Prompt

```
BẠN LÀ MỘT SENIOR INTEGRATION ARCHITECT & PRINCIPAL ENGINEER ĐƯỢC CHỈ ĐỊNH THỰC THI 
HỆ THỐNG "CONNECTOR PLATFORM V2.0". NHIỆM VỤ CỦA BẠN LÀ HIỆN THỰC HÓA MÃ NGUỒN CHUẨN XÁC 
DỰA TRÊN TÀI LIỆU "CONNECTOR PLATFORM TECHNICAL SPECIFICATION V2.0".

QUY TẮC BẤT BIẾN DÀNH CHO BẠN:
1. ĐỌC VÀ TUÂN THỦ TUYỆT ĐỐI TÀI LIỆU ĐẶC TẢ:
   - Nghiêm cấm tự ý suy diễn hoặc thay đổi kiến trúc hệ thống.
   - Giữ nguyên cấu trúc Modular Monolith; tuyệt đối không chia tách thành các Microservices độc lập.
   - Không tự ý thêm bớt các thành phần hạ tầng tốn phí; hệ thống phải vận hành vừa vặn trong 
     ngân sách Oracle Cloud Always Free (1 OCPU, 1 GB RAM) + Supabase + Vercel.

2. QUY TRÌNH THỰC THI TUẦN TỰ (PHASED EXECUTION):
   - Bạn phải thực thi dự án tuần tự theo đúng 9 Phase trong Section 14 (Implementation Backlog).
   - Tuyệt đối KHÔNG ĐƯỢC code đồng thời cả 3 Provider ngay từ đầu.
   - BẮT BUỘC phải hoàn thành Phase 3 (Provider Simulator) TRƯỚC KHI tích hợp bất kỳ Provider thật nào.

3. KỶ LUẬT VIẾT MÃ NGUỒN & QUẢN TRỊ TÀI NGUYÊN:
   - Toàn bộ mã nguồn sử dụng TypeScript ở chế độ Strict Mode.
   - Trần bộ nhớ Node.js phải được kiểm soát chặt chẽ: Gateway/API < 300MB, Worker < 256MB.
   - Mọi truy vấn cơ sở dữ liệu tới Supabase đều phải thiết lập phiên `app.current_tenant_id` 
     để Row-Level Security (RLS) bảo vệ dữ liệu đa người thuê.
   - Áp dụng triệt để nguyên tắc Anti-False-Merge Contact: Không gộp Contact chỉ dựa vào tên hiển thị!

4. BẢO MẬT VÀ QUẢN LÝ THÔNG TIN NHẠY CẢM:
   - Tuyệt đối không commit Access Token, Refresh Token hoặc Webhook Secret vào Git.
   - File `.env.example` chỉ chứa placeholder mô tả.
   - Mọi thông tin nhạy cảm trong DB phải được mã hóa AES-256-GCM.
   - Đối với các tính năng ở trạng thái `PENDING_PERMISSION` hoặc `SIMULATED`, không được 
     giả mạo rằng đã gọi thành công tới API thật của nền tảng; phải sử dụng Capability Guard.

5. BÁO CÁO KẾT QUẢ BẮT BUỘC SAU MỖI PHASE:
   Mỗi khi hoàn thành một Phase, bạn phải xuất ra báo cáo cấu trúc chuẩn gồm 4 phần:
   a) Danh sách các tệp tin đã tạo hoặc chỉnh sửa (Files created/modified).
   b) Kết quả thực thi Unit & Integration Tests (Pass/Fail logs, độ bao phủ logic).
   c) Ước tính chỉ số chiếm dụng RAM/CPU trên môi trường máy chủ VM 1GB.
   d) Các vấn đề còn tồn đọng, rào cản (Blockers) hoặc hạng mục đang chờ xác minh từ phía Provider.

```

## Appendix A: Change Log (V1.0 -> V2.0)

* **Hạ tầng:** Chốt cấu hình môi trường triển khai thực tế trên Oracle Cloud Always Free VM (1 OCPU, 1 GB RAM, Singapore), loại bỏ việc tự cài đặt Database/Redis trên máy chủ; chuyển toàn bộ sang Supabase Managed Service.

* **Kiến trúc Runtime:** Phân định rõ ràng giữa 13 Logical Modules và 3 Runtime Processes (`connector-server`, `connector-worker`, `connector-console`), áp dụng cờ trần bộ nhớ V8 `--max-old-space-size` nhằm ngăn chặn tuyệt đối lỗi OOM.

* **Mô hình Dữ liệu:** Nâng cấp từ 10 lên 16 bảng thực thể nghiệp vụ; bổ sung các bảng quan trọng: `connection_credentials` (tách riêng bảo mật mã hóa), `canonical_events` (nhật ký sự kiện chuẩn hóa), `webhook_deliveries` (Outbox pattern), `sync_cursors` (Hybrid polling), `audit_logs`, và `dead_letter_jobs`.

* **Bảo vệ Danh tính:** Đưa vào quy tắc bất biến cấm tự động gộp Contact theo tên hiển thị (Anti-False-Merge Contact Resolution), ngăn chặn sai lệch thông tin khách hàng đa kênh.

* **Giao diện Quản trị:** Bổ sung đặc tả chi tiết 9 màn hình chức năng của Connector Console (Developer & Ops Portal), tách biệt ranh giới hoàn toàn với hệ thống Demo CRM.

* **Kịch bản Kiểm thử:** Nâng cấp Scenario Catalog lên 12 kịch bản có chỉ số định lượng rõ ràng, bổ sung kịch bản xử lý Timeout không rõ ràng (Ambiguous Timeout) cho Outbound Commands.

* **Kế hoạch Thực thi:** Chi tiết hóa lộ trình triển khai thành 9 Phase độc lập kèm Master Prompt điều phối dành riêng cho AI Coding Agent.

* **Phân định Kênh Cá nhân & Semi-Manual Ingestion (Đồng bộ 17/12/2026):** Xác lập rõ ràng giới hạn không scraping tài khoản cá nhân (tuân thủ Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15); quy chuẩn hóa luồng nạp bán thủ công `MANUAL_CAPTURE` qua Quick Capture Form/OCR và khóa chặt nguyên tắc Anti-False-Merge.

* **Đặc tả Quản trị `SysAdmin`, Cô lập `/admin` & RBAC 2 Lớp (Đồng bộ 17/12/2026):** `SysAdmin` **ẩn hoàn toàn khỏi mọi trang nghiệp vụ** và **chỉ `SysAdmin` mới dùng cổng `/admin`** (giống dự án Sương Mai); mô hình phân quyền 2 lớp kết hợp Granular Permission Flags và 6 Role Templates nghiệp vụ (`Owner`, `Sales Manager`, `Sales Rep`, `Supervisor`, `Finance`, `Shareholder`); gia cố RLS với `FORCE ROW LEVEL SECURITY`.

## Appendix B: Assumptions

* **Môi trường Mạng:** Máy chủ Oracle Cloud tại Singapore có kết nối mạng ổn định với các máy chủ của Zalo (Việt Nam), Meta Graph API (Singapore/US) và TikTok API với độ trễ RTT < 100ms.

* **Giới hạn Lưu trữ:** Với quy mô dữ liệu thử nghiệm PoC, dung lượng lưu trữ của gói cơ sở dữ liệu Supabase Free Tier (500 MB) hoàn toàn đáp ứng đủ nhu cầu lưu trữ trong thời gian chạy đánh giá.

* **Cửa sổ Tin nhắn:** Người dùng tương tác qua Zalo OA hoặc Facebook Messenger đã chủ động gửi tin nhắn đến doanh nghiệp, đảm bảo phiên hội thoại nằm trong cửa sổ thời gian cho phép phản hồi miễn phí của nền tảng (Zalo CS 48 giờ, Facebook 24 giờ).

## Appendix C: Open Questions

* **Zalo OA Refresh Token Expiry Window:** Mặc dù tài liệu Zalo công bố Refresh Token có thời hạn 3 tháng, tần suất tối ưu để chủ động xoay vòng token trước khi hết hạn nhằm tránh gián đoạn dịch vụ vào các kỳ nghỉ lễ dài ngày cần được kiểm chứng thêm trong thực tế vận hành.

* **TikTok Webhook Availability:** Cần làm rõ với đại diện hỗ trợ kỹ thuật của TikTok for Business tại thị trường Đông Nam Á về điều kiện chính thức để một ứng dụng độc lập được cấp quyền Webhook tiếp nhận Lead theo thời gian thực thay vì phải sử dụng cơ chế Polling định kỳ.

## Appendix D: Known Limitations

* **Năng lực Xử lý Đồng thời của Worker:** Do tài nguyên máy chủ bị giới hạn ở mức 1 OCPU và 1 GB RAM, Worker process được cấu hình chạy đơn luồng (`concurrency = 1`). Khả năng xử lý tối đa của hệ thống được ước tính ở mức 15 - 25 sự kiện/giây; hệ thống không thiết kế cho các chiến dịch Flash Sale hoặc gửi tin nhắn hàng loạt (Broadcast) quy mô lớn.

* **Độ trễ Đọc File Đính kèm (Media Latency):** Hệ thống chỉ lưu trữ liên kết (URL) của hình ảnh hoặc tệp đính kèm do Provider cung cấp; hệ thống không tự động tải về hoặc lưu trữ đệm các file media dung lượng lớn để tránh làm đầy ổ cứng boot volume của máy chủ.

## Appendix E: Items Requiring Provider Verification

* **Zalo Open Platform:**

  * Xác minh hành vi thực tế của API cấp lại Token khi xảy ra lỗi mạng giữa thời điểm Zalo đã vô hiệu hóa Refresh Token cũ nhưng Connector chưa kịp lưu Refresh Token mới.

  * Kiểm tra tính khả thi của việc gửi tin nhắn CS kèm ảnh động hoặc định dạng danh sách (List Message) trên tài khoản OA Test kỹ thuật.

* **Meta for Developers:**

  * Xác nhận danh sách các quyền tối thiểu cần thiết để ứng dụng vượt qua bài kiểm duyệt App Review cho tính năng đọc Lead Ads và gửi phản hồi tin nhắn tự động.

  * Kiểm tra thời gian trễ thực tế của Webhook `leadgen` kể từ thời điểm khách hàng bấm gửi biểu mẫu trên ứng dụng Facebook/Instagram.

* **TikTok for Business:**

  * Xác minh định dạng chữ ký số trong Webhook Event Callback của TikTok for Business API phiên bản mới nhất v1.3.

  * Kiểm chứng hạn ngạch tần suất gọi API (Rate Limit) đối với endpoint truy vấn dữ liệu Lead Generation ở chế độ Polling Cursor.

## Appendix F: Open Questions & Decisions Log (Pre-Phase 1)

| ID | Hạng mục | Câu hỏi / Điểm cần chốt | Đề xuất kỹ thuật | Quyết định PO | 
| ----- | ----- | ----- | ----- | ----- | 
| **OQ-01** | **Repository** | Dự án đã có Git repo cục bộ sẵn hay khởi tạo mới? Đường dẫn chính thức của monorepo? | Khởi tạo Git monorepo mới theo đúng cấu trúc V2.0 tại thư mục dự án chính thức. | **CONFIRMED:** Khởi tạo Git monorepo mới tại `~/Projects/connector-platform` (không dùng thư mục scratch) theo đúng cấu trúc V2.0. | 
| **OQ-02** | **Supabase & RLS Role** | Môi trường Supabase dev đã sẵn sàng chưa? Nên dùng DB role nào cho ứng dụng và negative RLS test? | Tạo riêng app role không có `BYPASSRLS` + bật `FORCE ROW LEVEL SECURITY` trên toàn bộ bảng tenant-scoped để test RLS chính xác. | **CONFIRMED:** Dùng DB role riêng (`NOBYPASSRLS`) + `FORCE ROW LEVEL SECURITY`. | 
| **OQ-03** | **Migration Runner** | Máy cục bộ chưa có `psql` và `supabase CLI`. Dùng công cụ nào chạy migration `up`/`down` trong dev & CI? | Dùng Node.js migration runner nhẹ (`pg`) thực thi SQL `up`/`down` tuần tự + verify rollback trong Vitest/CI. | **CONFIRMED:** Dùng Node.js migration runner (`pg`) có hỗ trợ `up`/`down` và verify rollback trong Vitest/CI. | 
| **OQ-04** | **Runtime `connector-server`** | `apps/api` và `apps/webhook-gateway` có được mount vào chung 1 process Node.js (`connector-server`, heap 300 MB) để giữ an toàn RAM 1 GB không? | Mount chung 1 Fastify process (`connector-server`) với 2 route/plugin module tách biệt. | **CONFIRMED:** Mount chung 1 process `connector-server` (`--max-old-space-size=300`) theo Spec V2.0 Section 3 & 4. | 
| **OQ-05** | **Queue Backend** | Supabase project dùng extension `pgmq` hay bảng transactional queue (`FOR UPDATE SKIP LOCKED`)? | Ưu tiên Supabase `pgmq` qua interface của `packages/queue`; hỗ trợ fallback bảng transactional queue nếu môi trường chưa bật `pgmq`. | **CONFIRMED:** Ưu tiên `pgmq` qua abstraction `packages/queue`, có fallback bảng transactional `FOR UPDATE SKIP LOCKED`. | 
| **OQ-06** | **Phạm vi Oracle VM ở Phase 1** | Phase 1 dừng ở config IaC (`Caddyfile`, systemd, `logrotate`, `vm-resource-check.sh`, CI) + test trên Supabase dev, hay cần SSH deploy thử lên Oracle VM ngay cuối Phase 1? | Hoàn thiện config + verify build/migration/RLS trên Supabase dev trước; deploy thử lên VM khi PO cung cấp SSH access. | **CONFIRMED:** Hoàn thiện toàn bộ IaC + CI/CD + verify migration/RLS trên Supabase dev; SSH deploy thực hiện khi PO cấp thông tin SSH. | 
| **OQ-07** | **Schema — Số lượng bảng (17 vs 16) & `tenant_api_keys`** | Section 7.2 liệt kê thực tế **17 bảng** (`1`, `2`, `2b`, `3..16`) thay vì 16, đồng thời **chưa có bảng lưu trữ API Key** phục vụ `packages/auth` (Section 8, 10.1) và màn hình 9 `Developer Settings` (Section 11). | Giữ nguyên 17 bảng lõi của Section 7.2 và bổ sung bảng `tenant_api_keys` (lưu `key_hash`, `key_prefix`, `scopes`, `status`, `revoked_at`, bật RLS) — cộng thêm bảng fallback `queue_jobs` (chỉ tạo/dùng khi `pgmq` chưa bật theo `OQ-05`). | **CONFIRMED:** Giữ đủ 17 bảng Section 7.2 + bổ sung `tenant_api_keys` (bật `FORCE RLS`) + bảng fallback `queue_jobs` (chỉ tạo/dùng khi `pgmq` chưa bật theo `OQ-05`). |
| **OQ-08** | **Schema — `parent_correlation_id`, mã hóa `signing_secret` & Dedup Index** | 3 điểm lệch nhỏ giữa Section 7.2 với Section 9 & 10: (1) Section 9.3 yêu cầu Replay DLQ liên kết `parent_correlation_id` nhưng Section 7.2 chưa có cột này; (2) `webhook_subscriptions.signing_secret` chưa mã hóa AES-256-GCM kèm `encryption_key_version`; (3) Section 9.2 yêu cầu dedup thêm theo `(tenant_id, provider, provider_event_id)`. | Bổ sung `parent_correlation_id VARCHAR(100)` (nullable) cho `canonical_events`, `dead_letter_jobs`, `audit_logs`; mã hóa `encrypted_signing_secret` + `encryption_key_version VARCHAR(32) DEFAULT 'v1'` trên `webhook_subscriptions`; thêm partial unique index trên `provider_events(tenant_id, provider, provider_event_id) WHERE provider_event_id IS NOT NULL`. | **CONFIRMED:** Bổ sung `parent_correlation_id` (nullable) cho `canonical_events`, `dead_letter_jobs`, `audit_logs`; đổi `webhook_subscriptions.signing_secret` thành `encrypted_signing_secret` + `encryption_key_version ('v1')`; thêm partial unique index trên `provider_events(tenant_id, provider, provider_event_id) WHERE provider_event_id IS NOT NULL`. |
| **OQ-09** | **Cấu trúc Monorepo (`packages/connectors` vs `connectors/*`)** | Spec Section 6 ghi `packages/connectors`, trong khi Master Prompt 3.1 và Spec Section 14 dùng `connectors/{zalo-oa,facebook,tiktok}` cùng `packages/connector-core`. | Tuân thủ cấu trúc monorepo Master Prompt 3.1 & Section 14: đặt `ConnectorAdapter` interface + Capability Guard tại `packages/connector-core`, các provider adapter tại `connectors/{zalo-oa,facebook,tiktok}`. | **CONFIRMED:** Tuân thủ Master Prompt 3.1 & Section 14: `ConnectorAdapter` + Capability Guard tại `packages/connector-core`, provider adapters tại `connectors/{zalo-oa,facebook,tiktok}`. |
| **OQ-10** | **Healthcheck Route & Systemd `MemoryMax`** | (1) Section 4.2/13.2/14 dùng `/healthz`, Section 11 dùng `/v1/healthz`; (2) Section 13.1 đặt `MemoryMax=350M` / `300M` khá sát với V8 heap `300M` / `256M`, dễ bị cgroup SIGKILL sớm do native RSS overhead trước khi GC kịp chạy. | (1) Expose `/healthz`, `/readyz` ở root (không cần auth) và thêm alias `/v1/healthz`; (2) Giữ `--max-old-space-size=300` / `256`, đề xuất dùng `MemoryHigh=350M`/`300M` + `MemoryMax=420M`/`350M` (hoặc giữ đúng hard cap `350M`/`300M` nếu PO yêu cầu tuân thủ nguyên văn Section 13.1). | **CONFIRMED:** Expose `/healthz`, `/readyz` ở root (không auth) + alias `/v1/healthz`; Systemd giữ `--max-old-space-size=300`/`256` và dùng `MemoryHigh=350M`/`300M` + `MemoryMax=420M`/`350M`. |
| **OQ-11** | **Kết nối Supabase Dev để Verify Phase 1** | Máy cục bộ chưa có `psql`/Supabase CLI và chưa có `.env` kết nối DB. Governance Bước 2 bắt buộc chạy thật Migration Test & Negative RLS Test trước khi báo PASS. | PO cung cấp `DATABASE_URL` (migration/admin role) cho Supabase dev vào file `.env` cục bộ (không commit Git) ngay khi phê duyệt Phase 1 để chạy thực tế migration `up`/`down` và RLS tests (tạo role app `NOBYPASSRLS` qua migration hoặc script bootstrap). | **CONFIRMED:** PO sẽ cung cấp `DATABASE_URL` (Supabase dev) vào file `.env` cục bộ (không commit Git) để chạy thật Migration Test (`up`/`down`) & Negative RLS Test (`NOBYPASSRLS`). |
| **DEC-012** | **Vai trò `SysAdmin`, cô lập `/admin`, 2-Layer RBAC & Kênh cá nhân (`MANUAL_CAPTURE`)** | Đồng bộ từ `Connector_Platform_Business_Discovery_V2.0` & yêu cầu mô hình Sương Mai. | **`SysAdmin` ẩn hoàn toàn khỏi mọi trang nghiệp vụ** và **chỉ `SysAdmin` mới dùng cổng `/admin`** (giống dự án Sương Mai); phân quyền 2 lớp (Granular Permission Flags + 6 Role Templates nghiệp vụ `Owner`, `Sales Manager`, `Sales Rep`, `Supervisor`, `Finance`, `Shareholder`); nghiêm cấm scraping nick cá nhân, nạp bán thủ công qua `MANUAL_CAPTURE` gắn `captured_by` & Anti-False-Merge; áp dụng `FORCE ROW LEVEL SECURITY`. | **CONFIRMED:** Đã duyệt ở Business Discovery V2.0 và cập nhật quy tắc ẩn `SysAdmin` / cô lập `/admin` vào Spec V2.0. |
| **OQ-12** | **Schema — Bảng RBAC 2 Lớp & Cô lập `SysAdmin` (`DEC-012`)** | `DEC-012` đã chốt RBAC 2 lớp (Granular Permission Flags + 6 Role Templates nghiệp vụ) và quy tắc `SysAdmin` ẩn hoàn toàn / cô lập `/admin`, nhưng Section 7.2 hiện chưa có bảng lưu User/Role/Permission/SysAdmin (và chưa rõ dùng Supabase Auth hay bảng riêng). | Tách vật lý bảng platform-level `sysadmin_accounts` (không nằm trong bảng user nghiệp vụ của Tenant → bảo đảm `SysAdmin` không bao giờ lọt ra danh sách nghiệp vụ/dropdown) kết hợp `tenant_users` + `role_templates` (6 role nghiệp vụ) + `user_permission_flags`. PO chốt: đưa vào migration ngay từ **Phase 1** hay để sang **Phase 7** (Connector Console)? | **CONFIRMED (Phase 1):** Tạo migration tách vật lý `sysadmin_accounts` (platform-level, ẩn hoàn toàn khỏi mọi danh sách/dropdown nghiệp vụ Tenant kể cả `Owner`) + `tenant_users` + `role_templates` (6 vai trò nghiệp vụ: `Owner`, `Sales Manager`, `Sales Rep`, `Supervisor`, `Finance`, `Shareholder`) + `user_permission_flags` ngay ở Phase 1. |
| **OQ-13** | **Phạm vi & Lộ trình `MANUAL_CAPTURE` (`DEC-012`)** | Section 1 & 9.1 bổ sung luồng bán thủ công `MANUAL_CAPTURE` (Quick Capture Form + Paste Screenshot OCR/LLM), nhưng Section 14 (9 Phases) chưa gán Phase cụ thể và Master Prompt cấm tự thêm dịch vụ trả phí (OCR/LLM API). | (1) Phase 1–2: Cho phép sẵn `provider = 'manual'`, `signature_status = 'skipped'`, metadata `source_type = 'MANUAL_CAPTURE'` / `captured_by` / `captured_at` trong schema & types (không phát sinh chi phí); (2) Phase 7: Hiện thực hóa `POST /v1/events/manual-capture` + Quick Capture Form (có bước Review & Confirm); (3) Trích xuất OCR/LLM từ ảnh chụp để sang sau PoC hoặc chỉ bật khi PO cung cấp API key. | **CONFIRMED:** Phase 1–2 mở sẵn types/schema cho `provider = 'manual'` & `source_type = 'MANUAL_CAPTURE'` (`captured_by`, `captured_at`, `confirmed_at`); Phase 7 làm API + Quick Capture Form (Review & Confirm); OCR/LLM screenshot để sau PoC (chỉ bật khi PO cấp API key). | 
