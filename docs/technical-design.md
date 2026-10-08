# PaperHub｜技术设计与实施契约

> 状态：待正式开发。本文件是后续工程的实现依据，不代表服务已运行。当前交付只有产品文档与独立静态原型，不安装生产依赖、创建云资源或执行论文批量抓取。

## 1. 架构决策

```text
Browser
  │ HTTPS
Caddy
  └─ Next.js + TypeScript
      ├─ Better Auth + 邀请／成员授权
      ├─ 检索、详情、收藏、笔记 API
      ├─ Drizzle ORM
      └─ PostgreSQL + pgvector
          ├─ 规范化论文与原始来源数据
          ├─ 用户／课题组数据、索引
          └─ Graphile Worker 持久化任务
                └─ 独立 Node.js Worker
                    ├─ arXiv / OpenAlex / GitHub
                    └─ 外部 Chat / Embeddings 适配器
```

- UI：Tailwind CSS、shadcn/ui；阅读器使用 PDF.js。
- 首版一个课题组、单节点云部署；预留 team_id，但不引入多租户计费或组织市场。
- PostgreSQL 同时承担事务、英文全文检索、向量检索与轻量队列，避免首版同时维护 Redis 和独立搜索集群。
- Graphile Worker 使用独立 schema；采用其正式迁移工具，不由 ORM 手工重建队列表。
- 依赖选定版本后锁定 lockfile；升级先验证认证、数据库扩展和 PDF.js 安全公告。

## 2. 数据模型

所有业务主键使用 UUID；时间存储 UTC，界面默认 Asia/Shanghai。来源日期是文献语义日期，不通过时区转换改变已知出版日期。

### 论文与来源

| 实体 | 关键字段／约束 |
| --- | --- |
| papers | id, title, abstract, language, document_type, publication_year, publication_month?, publication_day?, date_precision, publication_status |
| paper_identifiers | paper_id, namespace, normalized_value；namespace + normalized_value 唯一 |
| paper_sources | paper_id, source, source_id, raw_payload, source_modified_at, fetched_at；source + source_id 唯一 |
| paper_versions | paper_id, source, version_id, version_date, source_url；来源版本唯一 |
| subjects | id, parent_id, label_zh, label_en, taxonomy, source_key |
| paper_subjects | paper_id, subject_id, mapping_method；组合唯一 |
| paper_assets | paper_id, version_id?, kind, source_url, oa_status, license, redistribution_allowed, verification_status, checked_at |
| code_links | paper_id, repository_url, relation, evidence_url, license, default_ref, verified_at, availability |
| citation_snapshots | paper_id, source, count?, measured_at；不跨来源求和 |

出版日期只使用确知精度：日期未知不能填成 1 月 1 日。保存原始来源日期和来源精度证据；来源只给规范化日期而不能证明日精度时降为较低精度。

代码关系枚举：`official | community | unverified`；没有链接使用空集合，不能由“标题相近”得到 official。

`oa_status` 与 `redistribution_allowed` 独立；后者默认 false。撤稿／撤回信息保留来源和时间；不能将删除来源记录简单理解为论文从未存在。

### 索引与 AI

| 实体 | 关键字段／约束 |
| --- | --- |
| paper_embeddings | paper_id, model_fingerprint, input_hash, embedding, indexed_at |
| ai_artifacts | paper_id, artifact_type, input_hash, prompt_version, model_fingerprint, payload, evidence, created_at |
| search_runs | user_id, normalized_filters, scope, source_status, preference_version, original_order, assisted_order, evidence_scope, expires_at；仅发起用户可读 |

- 英文原始标题／摘要建立加权 tsvector + GIN，标题权重大于摘要。
- 原始中文元数据及已确认的中文译名用 pg_trgm 辅助匹配；短中文查询使用有界候选回退，不声称已有完备中文分词。
- 中英混合问题通过公开元数据向量和术语扩展补充召回。
- pgvector HNSW 按模型指纹／维度建立隔离索引；实际维度由所选 Embeddings 模型决定，启用前检查扩展支持与返回向量长度。
- 增加 `publication_year/date`、引用最新快照、来源标识、学科关联索引；用 EXPLAIN ANALYZE 验证组合过滤。
- 语义索引缺失不意味着记录不可关键词检索，返回 pending_embedding_count。

### 课题组与个人数据

| 实体 | 关键字段／约束 |
| --- | --- |
| teams / memberships | team_id, user_id, role, status；成员关系唯一 |
| invitations | team_id, email, token_hash, expires_at, revoked_at, consumed_at |
| collections | team_id, owner_id, visibility: private/team, name |
| collection_items | collection_id, paper_id, added_by, tags；集合与论文唯一 |
| user_preferences | user_id 唯一, ai_enabled 默认 false, revision, updated_at；只接受当前会话用户修改 |
| reading_states | user_id, paper_id, state；组合唯一 |
| notes | owner_id, paper_id, body, revision；私人笔记 |
| comments | collection_id, paper_id, author_id, body；仅共享集合 |
| saved_searches | owner_id, team_id, visibility, query, exclude_terms, filters, enabled |
| sync_runs / source_checkpoints | source, job_type, cursor, successful_watermark, progress, error_code |
| usage_budgets / usage_events | provider, scope: user/team, owner_id, window, limit, reserved_cost, actual_cost |
| audit_logs | actor_id, action, object_id, safe_metadata, created_at |

认证用户、会话与验证表交由 Better Auth 管理；停用成员在每次服务端访问都重新检查，不能依赖尚未到期的会话缓存。

## 3. 权限与邀请流程

1. 管理员创建绑定邮箱的邀请，使用加密安全随机令牌；数据库仅保存哈希。
2. 原始邀请链接仅显示／发送一次，7 天到期，可撤销；不记录到业务日志。
3. 通过自定义服务端邀请注册流程封闭公开注册；认证库旁路注册接口同样必须拒绝。
4. 在事务内锁定邀请，验证邮箱、有效期、撤销状态和未消费状态，再建立用户／成员关系并消费令牌；失败回滚，重复提交只成功一次。
5. 密码散列、会话、CSRF 和邮箱验证使用成熟库，不自行实现弱替代。
6. 邮件发送使用 outbox／异步重试，不让 SMTP 失败造成半注册账号；管理员可复制邀请链接。

所有对象读取／修改先查询成员状态和所有者／集合可见性。普通管理员页面不享有读取私有笔记的旁路。UUID 难猜不能替代授权。

## 4. 采集与覆盖管理

### arXiv

- 初始近一年回填：按 submittedDate 和分类切片；查询超过窗口则按更小日期区间拆分。
- 持续同步：OAI-PMH `https://oaipmh.arxiv.org/oai`，从成功水位回放，遵循来源 datestamp 语义。
- datestamp 只用于元数据修改同步，不能用来推断原始发表日期。
- 同一来源所有抓取任务串行共享限流：至少 3 秒间隔、最多 1 个连接；处理 Retry-After。
- 分页结果先幂等 upsert；全部页面落库后推进水位。令牌过期则从安全水位重跑。
- 首次回填和增量窗口交叠，以标识唯一约束去重，避免导入期间漏掉新记录。

### OpenAlex

- 配置来源 API key，并读取实际额度／计费信息；不要假设历史文档中的免费额度永久适用。
- 使用 cursor 分页、select 字段和批量 ID 查询；单页上限以当时官方文档为准。
- 近期：每日回查关注范围近 90 天，每周分批回查近一年。
- 经典：按 field × decade，引用 ≥100、降序 Top 100；更早于 1900 年合为一个区间。每月刷新精选成员，不删除已保存论文。
- 引用：经典和收藏论文每周刷新；请求预算不足则顺延并显示快照时间。
- 按发布日期回查不能保证发现所有晚收录的老文献；免费策略以覆盖提示、历史按需搜索和单篇刷新弥补。
- `from_created_date`、`from_updated_date` 的精确变更过滤是付费能力，不默认启用。
- 保留来源合并／删除映射，避免上游 ID 合并后不断新增重复记录。

### 调度、恢复与告警

- 时区 Asia/Shanghai：12:30 主任务、16:30 补查；配置可修改。
- 任务幂等键：`source + job_type + partition + window`，队列失败指数退避，永久错误进入待处理队列。
- 元数据成功即可搜索；向量、中文速读、代码校验分别失败、重试，不阻塞主链路。
- 单独记录 new_paper、new_version、backfill；当天导入的 2017 年论文不属于今日新发表。
- 暴露成功水位、失败率、积压、预算剩余和覆盖范围；管理员可重试单一批次。
- 来源正常但无公告显示“本次无新增”；不等同于超时、被限流或解析失败。

### 去重规则

1. 规范化 DOI、arXiv 基础 ID、OpenAlex ID；仅剥离已定义前缀、版本后缀。
2. 明确来源映射允许关联；预印本／期刊版本保留各自发布日期、许可和版本。
3. 相似标题、作者和年份只产生待确认候选，不自动合并。
4. 冲突信息保留字段级来源；引用只采用 OpenAlex 最新有效快照，不累加不同版本／来源。

## 5. 检索契约

### 硬筛选

- 同维度 OR、跨维度 AND；参数按 allowlist 解析，排序字段不能直接拼 SQL。
- 年／月／日分别要求最低已知精度；日区间不包含年精度记录，响应返回 precision_excluded_count。
- 未知引用／代码证据／PDF 地址不能通过要求其存在的筛选。
- “每日”依据同步事件／公告日期；通用发表时间筛选独立。

### 个人模型开关与调用边界

- 默认 `ai_enabled=false`。通过会话获得 user_id，客户端的账号 ID、URL 参数、保存检索参数不能代替身份认证或开启授权。
- `GET /api/me/preferences` 返回当前账号开关与 revision；`PATCH` 只接受布尔 ai_enabled 与预期 revision。版本冲突返回 409，让客户端重新确认，不静默覆盖。
- 服务端实际调用条件：有效成员会话 ∧ 当前账号开启 ∧ 本次功能请求 AI ∧ 系统允许 ∧ 供应商配置有效 ∧ 用户／团队预算足够。前端隐藏按钮不算拦截。
- 模型关闭走关键词／全文检索，不创建查询 Embedding、模型扩词、重排、速读或该账号关注方向的 AI 任务；可以继续访问元数据来源 API。已有摘要缓存可显式读取，但不触发补全。
- 每一个 Chat／Embeddings 出站调用，包括后台重试，派发前读取最新开关与 revision。任务携带 owner_id、preference_version、query_hash；关闭后取消未派发任务，禁止自动重试，忽略旧 revision 的迟到结果。
- 关闭确认以服务器持久化成功为准，客户端使用取消信号停止当前请求。已经提交供应商的请求可能无法撤回，仍如实结算已发生费用；不能承诺点击关闭后追回费用。
- 个人开关不改变其他成员设置。团队公共元数据向量化是独立的管理员任务，使用团队总开关及预算，不得由已关闭模型的个人请求触发。
- 新个人账号通过邀请创建，具有独立 user_id；旧演示账号的 localStorage 标识不能作为正式账号或导入授权。

### 混合排序（仅模型开关与服务门禁通过时）

1. 限制输入长度，解析中英文术语；建议的结构化约束需要用户确认。
2. 按硬筛选召回全文 Top 100 和向量 Top 100；向量搜索过滤后不足候选时扩展扫描或对有界候选精确计算，避免误称无结果。
3. 使用 `RRF score = Σ 1 / (60 + rank)` 融合，规范化后的在线结果重复检查硬条件。
4. 向外部 Chat 接口提交前 30 条公开标题／摘要，要求结构化输出 ID、相关等级与原文证据片段。
5. 校验 ID 属于候选且唯一、证据确实存在于相应输入字段、输出结构有效；失败时回退原始顺序。引用片段存在只是必要条件，不代表结论正确；无证据标为不足，缺失或低评分候选仍保留，不自动剔除。
6. 用户选择引用排序时跳过相关性排序；未知值靠后，ID 做稳定 tie-breaker。

返回 candidate_count、source_coverage、ai_status、evidence_scope；不把候选内排名宣传为全球最优结果。保留同一次候选快照的原始顺序、辅助顺序，切换对照不重新调用模型；模型不得改写学科、日期、引用、PDF／代码状态。

准确性评估：固定问题集、候选快照、人工相关性标注、模型／提示版本，按学科和中英文报告 Precision@10、nDCG@10 与候选 Recall@100；补充漏召回、错排、证据不支持结论的案例。至少 30 个问题是起点，不代表统计显著。确认领域质量前保持实验功能、默认关闭，不根据模型自报置信度宣称准确率。

### 成本、缓存与隐私

- 查询向量和公开摘要缓存包含输入哈希、模型指纹、提示版本；所有缓存有大小与 TTL 边界。
- 搜索结果缓存默认按用户隔离；共享的只有不含私有数据的论文 AI 产物。
- 原始查询视为潜在敏感信息，避免写日志；外部 AI 提示中不附带私人笔记或评论。
- 预算通过事务预留最高估算费用，完成后结算；避免并发请求先花费后发现超限。
- 未设置上限不启动批量付费任务；来源、Embedding、Chat 分别核算。
- 8 秒内外部未完成，返回本地结果与超时状态；允许用户显式继续等，后台任务设总截止时间和取消机制。

## 6. API 设计

所有成功响应带 request_id；错误格式为 `{ error: { code, message, retryable }, request_id }`。正文大小、数组数量、分页和速率有限制。业务接口默认要求有效成员会话。

| 接口 | 输入与输出 |
| --- | --- |
| GET /api/papers | filters、sort、cursor、limit；papers、next_cursor、coverage、precision_excluded_count |
| GET /api/me/preferences | 当前会话账号的 ai_enabled、revision；不接收任意 user_id |
| PATCH /api/me/preferences | ai_enabled、revision；返回已保存的开关、revision 与取消任务状态 |
| POST /api/search | query、filters、scope、requested_mode；服务器校验账号开关后返回本地结果、search_id、source_status、ai_status |
| GET /api/search/:id | 查询用户自己的扩展任务；结果、ready_to_merge、来源失败详情 |
| GET /api/papers/:id | 元数据、日期精度、版本、引用快照、资源证据 |
| POST /api/papers/import | identifier_type: doi/arxiv + identifier；不接收任意 URL |
| POST /api/papers/:id/summary | 当前公开内容哈希；模型关闭时返回 AI_DISABLED，不排队或调用供应商 |
| GET/POST /api/collections | 当前用户可见集合／创建集合，默认 private |
| POST /api/collections/:id/items | 加入论文；验证集合写权限 |
| PUT /api/papers/:id/reading-state | 当前用户阅读状态 |
| PUT /api/papers/:id/note | 当前用户笔记，revision 乐观锁 |
| POST /api/invitations | 管理员邀请，绑定邮箱和有效期 |
| POST /api/admin/sync-runs/:id/retry | 管理员重试指定失败任务 |

- 通用分页默认 20、最多 100；游标包含排序值和稳定 ID，不使用无限 offset 扫描。
- 数量统计标记 exact/estimated；查询完成前不展示假的总数。
- 日期精度不足、来源失败和部分向量未就绪以可机器处理的状态返回，而非全部变成空数组。
- BibTeX／RIS 正确转义字段；CSV 对 `= + - @` 等公式起始字段做文本防护，避免电子表格公式注入。

## 7. 资源与安全边界

- 生产环境所有用户内容走安全文本渲染；富文本必须采用严格 sanitizer，禁止不可信原始 HTML。
- XML 解析器禁用 DTD 和外部实体，设置文档大小／深度上限。
- 来源抓取只访问受控域名；禁止内网／回环／云元数据 IP，重定向每跳重新验证协议、域名、DNS 解析 IP；设置请求超时、响应大小和跳转次数。
- 用户导入只接受规范化 DOI 或 arXiv ID，经来源适配器构建 URL，不接受通用抓取代理。
- 外部链接限制 HTTPS，使用 noopener/noreferrer；不可把未过滤用户输入写入 href。
- PDF 默认由来源提供；无许可不保存／转发，不借 CORS 代理实现未经授权的再分发。
- GitHub 归档链接直达平台；不执行命令、不在服务器解压 ZIP。
- 论文摘要和仓库 README 是不可信资料；AI 不可因资料文本调用工具、读取密钥或改变权限。
- API key 只在服务端环境或密钥管理中，不写浏览器存储、HTML、日志或版本库。
- 管理员设置的 AI base URL 同样属于受控配置，验证目标并限制有权修改者。
- CSP、TLS、Secure/HttpOnly/SameSite 会话 cookie、CSRF 和限流随真实服务一并验收；静态原型不能替代这些措施。

## 8. 部署与容量

Compose 服务：`web`、`worker`、`postgres`、`caddy`。PostgreSQL 仅内部网络，持久卷独立于容器生命周期。web 使用非迁移数据库角色；数据库迁移作为受控发布步骤执行。

待部署配置项：DOMAIN、DATABASE_URL、AUTH_SECRET、SMTP、OPENALEX_KEY、AI_BASE_URL、AI_CHAT_MODEL、AI_EMBEDDING_MODEL、AI_EMBEDDING_DIMENSION、AI_API_KEY、各来源／AI 预算。文档不写真实值；原型不收集这些配置。

- 评估起点：8 核／16GB／200GB SSD，实际配置须经样本测量。
- 容量估算以 10 万条真实格式样本的平均行大小、向量、索引膨胀和 WAL 增长测量，再外推实际覆盖。
- 每日备份到独立加密位置，保留 7 个日备份与 4 个周备份；上线前恢复演练。
- 观测检索 p95、同步滞后、数据库大小、队列积压、外部调用错误和预算；不收集私人笔记正文。
- 数据层方案变更必须有可回滚迁移，来源失败不影响已有文献阅读。

## 9. 测试矩阵

| 层面 | 必测内容 |
| --- | --- |
| 采集 | 重复页、令牌过期、断点重跑、日期窗口边界、限流和无公告 |
| 去重 | 同 DOI、arXiv v1/v2、跨学科、标题近似不同论文、期刊关联 |
| 筛选 | 月末／闰日／跨年、精度缺失、多分类、未知引用、版本／收录日期 |
| 相关性 | ≥30 个中英文研究问题，标注相关集，比较 Precision@10、nDCG@10 |
| 降级 | AI 失败、额度耗尽、缺摘要、无向量、OpenAlex 部分失败 |
| 模型开关 | 新账号默认关闭；开关关闭时 Chat／Embeddings mock 调用为 0；跨账号不继承；URL／重试不能绕过；关闭时取消队列与忽略迟到结果 |
| 准确性护栏 | 硬条件不能被模型改写；输出未知／重复 ID 回退；证据不足不隐藏；普通／辅助顺序对应相同候选快照 |
| 资源 | 失效仓库、私有仓库、无 PDF、CORS、非再分发许可 |
| 权限 | 私人笔记越权、共享集合删除、撤销／过期／重复邀请、停用成员 |
| 安全 | XSS、SQL 参数、SSRF 重定向、XXE、提示注入、CSV 公式 |
| 性能 | 10 万条样本、20 并发会话；本地筛选 p95 <1 秒、首屏 <2 秒为待验证目标 |
| 运维 | 数据恢复、预算并发预留、失败任务重试、不泄漏密钥 |

## 10. 静态原型的实现约定

`../design/index.html` 内联 CSS、SVG 和 JavaScript，无外部依赖，无 fetch／XHR／远程模型。资源链接仅在用户主动点击时由浏览器打开。

- 演示数据与配置固定在脚本中；摘要／引用并非实时事实。
- 所有查询、笔记、保存方向和浏览器存储内容渲染前转义；不使用 eval 或用户可控代码执行。
- 本地存储使用 `paperhub.design.v2`，包含固定的 personal／lab 两个演示账号，以及课题组共享夹。收藏、笔记、阅读状态、关注方向、模型偏好按账号分开；旧 v1 私人资料仅迁移到 personal，保留旧 key 不删除。
- 解析输入按白名单验证，模型开关仅严格布尔 true 才能启用；未知账号回退 personal。没有服务端认证，本地分开保存并不是安全隔离。
- 存储受限时保留内存交互并提示，不能虚报跨刷新保存成功。模型偏好不写入检索 URL 或保存方向的筛选快照。
- 本地辅助演示通过标题／摘要命中展示证据和顺序，不是真实推理；开关关闭、查询改变或账号切换均作废旧演示任务。两种模式始终不发外部模型请求。
- 将输入草稿与已提交查询分开；input 即取消过期演示并同步其他检索框，不重建当前输入节点。compositionstart/end 期间延后完整页面渲染，Enter 不提前提交组词文本。
- 加载按钮使用 aria-disabled 配合事件处理防重入，保留键盘焦点；结束后仍可操作。切换排序仅改变展示，不清除本轮已生成依据或重新运行模型任务。
- 每轮展示本地规则版本、已评估数、总候选数、生成时间及实际模型调用 0 次；这些是演示状态，不是模型质量评测结果。
- 导出仅生成演示书目文件；不会下载论文或代码到服务器。
- 外部检索按钮仅演示加载、合并、来源故障，明确未发出真实查询。
- 管理页说明权限、邀请与预算设计，不接收真实邮箱、密码或 API key。
- 直接 file:// 可用；localhost 预览额外支持可靠的剪贴板 API，无法自动复制时显示可选择文本。

### 初版原型验证记录

已通过浏览器 DOM 交互回归：
- 经典跨年、最低引用、学科与 PDF／官方代码组合筛选；未知日期精度排除及非法日期提示。
- 中英文样例关键词匹配；额外未命中词不会被同义词扩展忽略。
- 保存关注方向时保留完整筛选，刷新后恢复；HTML 字符作为纯文本显示。
- 收藏、笔记刷新持久化；本页选择及 CSV／BibTeX Blob 包含对应记录。
- 历史扩展加载、显式合并、来源失败与 AI 降级；前进／后退恢复 URL 条件。
- 收藏触发列表重建后，关闭详情能恢复到新生成的同篇标题；合成 cancel 事件也能关闭并恢复焦点。
- 实测 452×666 窄屏无横向溢出；控制台未见异常，无非主动的外部网络请求。

验证限制：浏览器视图未挂载，截图与视口调整不可用；原生点击／键盘工具不可用，交互主要通过实际 DOM 控件的 click、change、submit 事件验证。桌面视觉截图、390px 指定尺寸和真实键盘 Escape 尚未验收；合成 cancel 不等同于真实键盘测试。编辑器语言服务未就绪，未获得最终 lint 报告。没有进行生产性能、真实认证或真实来源下载测试。

### 个人账号与模型控制回归记录

在上述浏览器限制下，新增 DOM 回归通过：
- personal／lab 的收藏、笔记、阅读状态、方向及开关分别保存；刷新后保留，旧 v1 资料只迁到 personal，旧 key 原值保留。
- 初次默认关闭；关闭时按钮和函数入口均拒绝启动辅助；URL、重置筛选和保存方向不能开启模型，非布尔值不被当作 true。
- LoRA 普通检索返回 2 篇，辅助演示调整顺序但不改变集合；原始顺序对照、引用量／日期排序保留证据且不新建任务。
- 处理中关闭、切换账号、修改条件、仅编辑输入但不提交，均作废旧任务；等待超过定时器期限无迟到依据。
- 三个检索框的草稿不被异步完成覆盖；焦点、输入节点与选区保留，未提交输入给出明确提示。
- 中文 compositionstart → input → Enter → compositionend 合成事件不提前提交、不替换输入节点；没有验证真实操作系统输入法。
- loading／ready 阶段按钮焦点保留；来源和 AI 失败均保留普通结果；开启授权不被表示为真实模型成功。
- 452px 视口无横向溢出，控制台无错误；未打开原文／代码外链，测试后恢复原始 v1/v2 存储。

仍需验收：1440px 桌面与 390px 手机截图、真实点击／输入法／键盘操作，以及接入真实服务后的权限、取消和费用控制。上述回归不能作为大模型准确性或生产安全性的验证。

## 11. 参考与待上线复核

- [arXiv API 条款](https://info.arxiv.org/help/api/tou.html)
- [arXiv 查询与分页](https://info.arxiv.org/help/api/user-manual.html)
- [arXiv OAI-PMH](https://info.arxiv.org/help/oa/index.html)
- [OpenAlex 认证与额度](https://help.openalex.org/api/authentication/)
- [OpenAlex 筛选与付费同步条件](https://help.openalex.org/api/filtering/)
- [OpenAlex 费用](https://help.openalex.org/access/example-costs/)
- [OpenAlex 同步与删除／合并](https://help.openalex.org/access/sync/)
- [GitHub 仓库归档](https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-zip)

上线前复核来源条款、授权、接口与价格；尚未验证的供应商、算力和检索质量不视为已承诺指标。
