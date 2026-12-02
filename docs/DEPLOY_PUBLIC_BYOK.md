# 部署公开 BYOK 在线体验站（Public BYOK Deployment Guide）

SheetLens v2 原生支持 **零服务器模型费用的公开 BYOK（Bring Your Own Key）部署模式**：
- 服务器端**无需填写任何 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`**；
- 每位访问者在浏览器左下角 **⚙ 模型设置** 中填入自己的 API Key（支持 DeepSeek、OpenAI、Anthropic、Gemini 及任意 OpenAI-Compatible 中转/自定义模型名），默认保存在 `sessionStorage`（关闭标签页即焚），服务器**绝不落盘、绝不记录日志**；
- 内置 **SSRF 防护**（`SHEETLENS_ALLOW_PRIVATE_BASE_URL=false` 阻止访问云主机 `169.254.169.254` 元数据与私网地址）、**单文件上传上限**（默认 30 MB）、**IP 限流**与 **严格 `sandbox="allow-scripts"` 报告沙箱**。

---

## 硬件建议

单容器 `Dockerfile` 已打包 **Node 22 + Python 3.12 + React 工作台 + LibreOffice Headless + Noto CJK 中文字体**：
- **推荐配置**：`2 vCPU / 2 GB RAM`（保障 LibreOffice Headless 全表公式重算与 DuckDB 流畅运行）；
- **最低配置**：`1 vCPU / 1 GB RAM`（适合中小表体验）；
- **持久化挂载**：`/data/sessions`（可选，用于重启后保留历史会话）。

---

## 方式零（最推荐零成本）：魔搭社区 ModelScope 创空间（国内免 VPN） & Hugging Face Spaces（海外 16GB 免费）

仓库已内置两个平台的专用 Docker Space 配置与一键同步脚本 [`scripts/deploy-space.sh`](../scripts/deploy-space.sh)：

### 🇨🇳 魔搭社区 ModelScope 创空间（中国大陆免梯子直连）
1. 登录 [魔搭社区创空间](https://modelscope.cn/studios) → 点击 **创建创空间** → SDK 选择 **Docker**，端口填 `3000`；
2. 拿到创空间 Git 地址后，在本地项目根目录执行 1 条命令即可自动打包推送：
   ```bash
   ./scripts/deploy-space.sh modelscope https://www.modelscope.cn/studios/<你的用户名>/sheetlens.git
   ```

### 🌍 Hugging Face Spaces（免费 2 核 16GB 内存，免信用卡）
1. 登录 [Hugging Face New Space](https://huggingface.co/new-space) → Space SDK 选择 **Docker (Blank)** → 硬件选择 **CPU Basic (Free, 16GB RAM)**；
2. 在本地项目根目录执行 1 条命令即可自动附带 [`deploy/huggingface/README.md`](../deploy/huggingface/README.md)（含 `sdk: docker`、`app_port: 3000`）推送构建：
   ```bash
   ./scripts/deploy-space.sh huggingface https://huggingface.co/spaces/<你的用户名>/sheetlens
   ```

---

## 方式一：Render 一键 Blueprint 部署（最省心，自带 HTTPS）

仓库根目录已内置 [`render.yaml`](../render.yaml)：
1. 将仓库推送到你的 GitHub；
2. 登录 [Render](https://render.com) → **New +** → **Blueprint** → 选择你的 GitHub 仓库；
3. Render 会自动读取 `render.yaml` 构建 Docker 镜像、挂载 `/data/sessions` 磁盘并分配 HTTPS 域名；
4. 访问 `https://<your-app>.onrender.com/api/health`，确认返回：
   - `"webUi": "react_dist"`
   - `"libreoffice": { "available": true, "tier": "recalculated_verified" }`
   - `"cjkFonts": { "available": true }`

---

## 方式二：Fly.io 部署（低延迟、闲时自动休眠省钱）

仓库根目录已内置 [`fly.toml`](../fly.toml)（默认 `hkg` 香港节点，`2 GB RAM`，闲时自动 `stop`，有请求秒级唤醒）：

```bash
# 1. 安装并登录 flyctl
brew install flyctl
fly auth login

# 2. 修改 fly.toml 中的 app 名称为全局唯一名（如 yourname-sheetlens）
# 3. 创建持久化卷并部署
fly apps create yourname-sheetlens
fly volumes create sheetlens_sessions --region hkg --size 3
fly deploy

# 4. 验证上线健康状态
curl -s https://yourname-sheetlens.fly.dev/api/health
```

---

## 方式三：Railway / Zeabur 部署（国内访问友好）

1. 在 Railway 或 Zeabur 新建项目 → 选择 **Deploy from GitHub Repo**；
2. 平台自动识别根目录 [`Dockerfile`](../Dockerfile)；
3. 配置环境变量：
   ```env
   HOST=0.0.0.0
   PORT=3000
   SHEETLENS_PORT=3000
   SHEETLENS_SESSIONS_DIR=/data/sessions
   SHEETLENS_ALLOW_PRIVATE_BASE_URL=false
   SHEETLENS_MAX_UPLOAD_MB=30
   ```
4. 绑定自动生成的公网 HTTPS 域名即可开用。

---

## 方式四：自有云服务器（VPS + Docker Compose + Caddy/Nginx）

```bash
git clone <your-repo-url> sheetlens
cd sheetlens
# 公开 BYOK 站无需在 .env 填任何模型 API Key
docker compose up --build -d
curl -s http://127.0.0.1:3000/api/health
```

### Nginx 反向代理注意事项（必须关闭 SSE 缓冲！）

SheetLens 对话采用实时 SSE 流式推送，若前置 Nginx，请确保关闭 `proxy_buffering` 并适当调大超时与上传上限：

```nginx
server {
    listen 443 ssl http2;
    server_name sheetlens.yourdomain.com;

    client_max_body_size 35m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 关键：保障 SSE 流式输出实时推送不断流
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }
}
```

---

## 公开站上线前安全检查清单

- [ ] **未设置**服务器端 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`（防止他人白嫖你的额度）；
- [ ] `SHEETLENS_ALLOW_PRIVATE_BASE_URL=false` 已开启（防止 SSRF 探测云厂商内网与元数据）；
- [ ] 全站启用 **HTTPS**（保证浏览器透传 BYOK Key 链路加密）；
- [ ] 若仅限小范围邀测，可配置 `SHEETLENS_ACCESS_TOKEN=<随机长口令>` 开启全站访问门槛；
- [ ] 定期清理 `/data/sessions` 中超过 7 天的旧会话目录（例如用 cron `find /data/sessions -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} +`）。
