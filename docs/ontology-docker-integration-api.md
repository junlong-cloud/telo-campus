# Telo-Campus 独立本体服务（Standalone Ontology Docker）对接接口契约

> 本文档供研发将专业本体引擎（如 `shanke-twin-ontology-v1` 或自研本体中台）独立打包为 Docker 容器部署时，与 `Telo-Campus` 服务端无缝联调使用。**前端 4 视图（文档 / Wiki / 5 级语义脑图 / 三色与三域本体图谱）与管理后台无需修改任何代码。**

---

## 1. 部署拓扑与安全边界

```text
浏览器（教师 / 院系管理员 / 校领导）
   │  Session Cookie / 若依 SSO
   ▼
Telo-Campus 服务端（唯一对外入口）
   ├─ 1. 验登录态、租户 tenant_id、院系 dept_id、专业 major_code 与角色
   ├─ 2. 计算当前用户允许访问的专业范围 allowedScopes（普通教师仅本专业，院系管理员看本院，校领导看全校）
   ├─ 3. 生成防伪 HMAC-SHA256 签名头（含时间戳防重放）
   ▼  校内 Docker 内网（严禁将本体容器端口直接暴露公网）
独立本体 Docker（TELO_ONTOLOGY_SERVICE_URL，如 http://ontology-service:18780）
   ├─ 校验 X-Telo-Timestamp（±300s 内）与 X-Telo-Signature
   └─ 仅在 X-Telo-Allowed-Scopes 范围内返回图谱 / 语义 / 实例 / 校验结果
```

- **优雅降级**：若 `TELO_ONTOLOGY_SERVICE_URL` 未配置，或独立本体容器短暂重启超时（默认 `4500ms`），`Telo-Campus` 自动回退至内置首批 5 专业真实快照（`assets/ontology/shanke-5majors-snapshots.json`），保障前台零白屏。

---

## 2. 环境变量配置（`Telo-Campus/.env`）

| 变量名 | 说明 | 示例 |
| :--- | :--- | :--- |
| `TELO_ONTOLOGY_SERVICE_URL` | 独立本体 Docker 内网基地址（不带末尾 `/`）；留空则使用内置快照 | `http://ontology-service:18780` |
| `TELO_ONTOLOGY_SERVICE_KEY` | Telo 与本体容器共享的 HMAC-SHA256 密钥（生产要求 ≥ 32 位随机串） | `replace_with_32char_ontology_secret` |
| `TELO_ONTOLOGY_TIMEOUT_MS` | 单次代理请求超时（毫秒，默认 `4500`，范围 `500–30000`） | `4500` |

### Docker Compose 编排示例片段

```yaml
services:
  ontology-service:
    image: registry.campus.internal/shanke-ontology:latest
    restart: unless-stopped
    environment:
      PORT: "18780"
      TELO_ONTOLOGY_SERVICE_KEY: "${TELO_ONTOLOGY_SERVICE_KEY}"
    # 仅暴露给内部 Docker 网络，不映射公网端口
    expose:
      - "18780"

  telo-campus:
    environment:
      TELO_ONTOLOGY_SERVICE_URL: "http://ontology-service:18780"
      TELO_ONTOLOGY_SERVICE_KEY: "${TELO_ONTOLOGY_SERVICE_KEY}"
```

---

## 3. 跨服务权限透传与 HMAC-SHA256 验签规范

`Telo-Campus` 每次代理请求都会附带以下 HTTP Header（见源码 `apps/server/src/ontology/docker-gateway.ts`）：

| Header | 含义 | 示例 |
| :--- | :--- | :--- |
| `X-Telo-Tenant-Id` | 租户 ID | `tenant-default` |
| `X-Telo-User-Id` | 当前用户 ID | `usr_9f2a1c` |
| `X-Telo-User-Role` | 系统角色（`admin` / `teacher` / `student`） | `teacher` |
| `X-Telo-Dept-Ids` | 所属院系 ID 列表（逗号分隔） | `dept_d01` |
| `X-Telo-Major-Codes` | 允许访问的专业代码（逗号分隔） | `280402` |
| `X-Telo-Allowed-Scopes` | 允许访问的本体命名空间（**升序逗号分隔**） | `major:280402@2027` |
| `X-Telo-Timestamp` | Unix 秒级时间戳 | `1798508000` |
| `X-Telo-Signature` | `sha256=<hex>` 签名值 | `sha256=3b8a...` |

### 签名原文（Canonical String）

```text
<X-Telo-Timestamp>.<HTTP_METHOD_UPPER>.<pathAndQuery>.<X-Telo-Tenant-Id>.<X-Telo-User-Id>.<X-Telo-Allowed-Scopes>
```

示例：
```text
1798508000.GET./api/bootstrap?scope=major%3A280402%402027.tenant-default.usr_9f2a1c.major:280402@2027
```

### Python 端验签参考代码（可直接用于 `kb_web_server.py` / FastAPI）

```python
import hashlib, hmac, os, time

def verify_telo_signature(method: str, path_and_query: str, headers: dict) -> tuple[bool, str]:
    secret = os.environ.get("TELO_ONTOLOGY_SERVICE_KEY", "").strip()
    if not secret:
        return True, ""  # 本地开发未配密钥时可按需放行，生产务必强制校验
    ts_str = headers.get("X-Telo-Timestamp", "")
    sig = headers.get("X-Telo-Signature", "")
    tenant_id = headers.get("X-Telo-Tenant-Id", "")
    user_id = headers.get("X-Telo-User-Id", "")
    allowed_scopes = headers.get("X-Telo-Allowed-Scopes", "")
    try:
        ts = int(ts_str)
    except ValueError:
        return False, "invalid_timestamp"
    if abs(int(time.time()) - ts) > 300:
        return False, "timestamp_expired"
    canonical = f"{ts}.{method.upper()}.{path_and_query}.{tenant_id}.{user_id}.{allowed_scopes}"
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        return False, "signature_mismatch"
    return True, ""
```

---

## 4. 独立本体 Docker 需提供的 6 个 HTTP 接口

全部直接兼容现有 `shanke-twin-ontology-v1/kb_web_server.py` 路由，返回 JSON（`Content-Type: application/json; charset=utf-8`）：

1. **`GET /api/bootstrap?scope=major:280402@2027`**
   - 返回指定专业的完整工作台快照：
     `{ scope, majors, active_major, documents, wiki_pages, semantics, semantic_tree, concept_skeleton, tri_color_graph, benchmark_plans, instances_by_concept, two_layer_graph, validation, guardrails, simulations, export_previews }`
   - 权限要求：必须核验请求的 `scope` 位于 `X-Telo-Allowed-Scopes` 内，越权返回 `403`。
2. **`GET /api/ontology/instances/:conceptKey?scope=major:280402@2027`**
   - 按概念中文名（如 `专业课程`、`标杆院校`、`国家职业`）按需返回全量实例表：`{ count, note, columns, rows, has_7elem_table, has_benchmark_matrix, benchmark_matrix }`。
3. **`POST /api/actions/validate`**
   - Body：`{ "scope": "major:280402@2027" }`
   - 返回：`{ validation: { passed_count, total_count, checks: [...] }, guardrails: [...] }`。
4. **`POST /api/actions/simulate`**
   - Body：`{ "scope": "major:280402@2027", "sim_index": 0 }`
   - 返回：`{ scenarios: [{ title, trigger, impact_by_lock: { AUTO, ALERT, LOCKED } }] }`。
5. **`POST /api/semantics`**（仅管理员可写，普通教师已被 Telo 网关在入口 `403` 拦截）
   - 新增语义词条并返回 `{ item }`。
6. **`PUT /api/semantics/:termId`**（仅管理员可写）
   - 更新语义词条口径与审定状态（`已审定` / `待审定`）并返回 `{ item }`。

---

## 5. 可选：Agent 侧独立本体 MCP 端点

如研发同步将只读本体查询封装为独立 Streamable-HTTP MCP（JSON-RPC 2.0），可在 Telo 管理后台 **「资源管理 → 连接器」** 配置 `campus-ontology-graph` 端点（或直接复用 Telo 网关转发的 `/api/mcp/ontology`），需实现以下 6 个标准只读工具：
- `ontology_browse`、`context_assemble`、`ontology_query`、`ontology_get_object`、`resolve_entity`、`evidence_read`。
